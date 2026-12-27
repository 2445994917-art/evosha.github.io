/* ===== shared/engine.js ===== */
// ==========================================================================
//  shared/engine.js —— 游戏引擎（唯一真源）
//
//  这份代码原来是 evosha.html 里的内联脚本，现在整体搬到这里：
//    * 浏览器：evosha.html / client 用 <script src="shared/engine.js"> 加载
//    * Node  ：server/headless-engine.js 用 vm 在带 DOM 垫片的沙箱里执行同一份文件
//
//  依赖（必须先加载）：
//    shared/rng.js        → window.EvoRng
//    shared/data.js       → window.EvoData（GENERALS / SKILLS）
//    shared/rules-core.js → window.EvoRules（hasSkill 等纯逻辑）
//
//  对外接口：执行完后挂 window.EvoEngine（initGame / actIntent / snapshotFor / on / io）
//  说明：文件里仍有 DOM 调用（渲染、动画、弹窗）。
//        Node 侧由 server/dom-shim.js 提供"什么都不做"的实现；
//        后续可以把渲染彻底拆到 client 层，让这里变成纯规则。
// ==========================================================================

(function(){
    // 联机模式：由 client/online.js 接管输入与渲染，引擎自己不再绑定单机版按钮
    const ONLINE = (typeof window !== 'undefined') && window.__EVO_ONLINE__ === true;
    // ===== AI 对战倍速（×1 / ×2 / ×4）=====
    // 只影响 AI 对战模式：引擎内所有 setTimeout 的延时按倍速缩短，动画播放速率也同步加速
    let aiSpeedMultiplier = 1;
    let aiSpeedActive = false;
    let _aiSpeedAnimTimer = null;
    const _rawSetTimeoutFn = (typeof window !== 'undefined' && window.setTimeout) ? window.setTimeout.bind(window) : globalThis.setTimeout.bind(globalThis);
    // ===== 单挑测试：后台快速模拟（无动画） =====
    // fastSimMode 打开后：引擎内 setTimeout 全部进快速队列立即执行；跳过渲染/动画/演示，日志只发事件
    let fastSimMode = false;
    // 单挑测试规则：只剩 1 名存活角色（或全灭）时立即结束对局并广播 soloEnd 事件
    let soloEndRule = false;
    let _fastQueue = [];
    let _fastRunning = false;
    let _fastChan = null;
    let _fastWakeScheduled = false;
    // 用 MessageChannel 做"宏任务"调度：每一步之间让浏览器清空 Promise 微任务队列，
    // 保证快速模拟里的 async 结算顺序与正常速度一致（否则演示/技能链会重入）。
    function _fastEnsureChan() {
        if (_fastChan || typeof MessageChannel === 'undefined') return;
        _fastChan = new MessageChannel();
        _fastChan.port1.onmessage = function () { _fastPump(); };
    }
    function _fastWake() {
        if (_fastWakeScheduled) return;
        _fastWakeScheduled = true;
        _fastEnsureChan();
        if (_fastChan) {
            try { _fastChan.port2.postMessage(0); return; } catch (e) { _fastChan = null; }
        }
        _rawSetTimeoutFn(_fastPump, 0);
    }
    function _fastSchedule(fn, args) {
        _fastQueue.push(function () { try { fn.apply(null, args); } catch (e) { console.error('[fastSim]', e); } });
        if (!_fastRunning) { _fastRunning = true; _fastWake(); return; }
        if (!_fastWakeScheduled) _fastWake();
    }
    function _fastPump() {
        _fastWakeScheduled = false;
        if (!fastSimMode || _fastQueue.length === 0) { _fastRunning = false; return; }
        const job = _fastQueue.shift();
        try { job(); } catch (e) { console.error('[fastSim]', e); }
        if (_fastQueue.length === 0) { _fastRunning = false; return; }
        _fastWake();
    }
    function setTimeout(fn, ms, ...args) {
        if (fastSimMode) { _fastSchedule(fn, args); return 0; }
        let d = ms;
        if (aiSpeedActive && aiSpeedMultiplier > 1 && typeof ms === 'number' && ms > 0) {
            d = Math.max(1, Math.round(ms / aiSpeedMultiplier));
        }
        return _rawSetTimeoutFn(fn, d, ...args);
    }
    function applyAiSpeedToAnimations() {
        if (typeof document === 'undefined' || !document.getAnimations) return;
        const f = aiSpeedActive ? aiSpeedMultiplier : 1;
        try {
            document.getAnimations().forEach(a => {
                try {
                    if (typeof a.updatePlaybackRate === 'function') a.updatePlaybackRate(f);
                    else a.playbackRate = f;
                } catch (e) {}
            });
        } catch (e) {}
    }
    function startAiSpeedAnimationSync() {
        if (_aiSpeedAnimTimer) return;
        if (typeof setInterval !== 'function') return;
        _aiSpeedAnimTimer = setInterval(() => { if (aiSpeedActive) applyAiSpeedToAnimations(); }, 100);
    }
    function setAiSpeed(v) {
        aiSpeedMultiplier = (v === 4 ? 4 : (v === 2 ? 2 : 1));
        const btn = (typeof document !== 'undefined') ? document.getElementById('btnAiSpeed') : null;
        if (btn) btn.textContent = `倍速 ×${aiSpeedMultiplier}`;
        applyAiSpeedToAnimations();
        if (aiSpeedActive) startAiSpeedAnimationSync();
    }
    const PHASES = ['准备阶段','判定阶段','摸牌阶段','出牌阶段','弃牌阶段','结束阶段'];
    const SHA_NAMES = ['杀', '火杀', '雷杀'];
    const EQUIP_SLOTS = ['weapon', 'armor', 'jia1', 'jian1'];
    // 可赋的非装备牌名
    const FU_CANDIDATES = ['杀','火杀','雷杀','闪','桃','酒','决斗','过河拆桥','顺手牵羊','无中生有','借刀杀人','无懈可击','南蛮入侵','万箭齐发','桃园结义','五谷丰登','火攻','铁索连环','乐不思蜀','兵粮寸断','闪电'];

    // 风起可选的普通锦囊（无懈可击需要响应时机，不作为主动使用项）
    const FENG_QI_TRICKS = ['决斗','过河拆桥','顺手牵羊','无中生有','借刀杀人','南蛮入侵','万箭齐发','桃园结义','五谷丰登','火攻','铁索连环'];

    // 【月隐】七星对应的七个条件（第 N 枚星 ↔ 第 N 条条件）
    // kind: 'state' = 随时可判定的状态条件；'event' = 只在特定事件发生时才可能成立
    const STAR_CONDITIONS = [
        { id: 1, text: '你没有手牌',             kind: 'state', check: (p, ctx) => p.hand.length === 0 },
        { id: 2, text: '受到火焰伤害',           kind: 'event', check: (p, ctx) => !!ctx && ctx.type === 'damage' && ctx.damageType === 'fire' },
        { id: 3, text: '受到雷电伤害',           kind: 'event', check: (p, ctx) => !!ctx && ctx.type === 'damage' && ctx.damageType === 'thunder' },
        { id: 4, text: '流失体力',               kind: 'event', check: (p, ctx) => !!ctx && ctx.type === 'loss' },
        { id: 5, text: '伤害来源有至少4张装备',   kind: 'event', check: (p, ctx) => !!(ctx && ctx.source) && getAllEquipCards(ctx.source).length >= 4 },
        { id: 6, text: '你的判定区有至少2张牌',   kind: 'state', check: (p) => p.judgeArea.length >= 2 },
        { id: 7, text: '仅有2名角色',             kind: 'state', check: () => players.filter(x => x.isAlive).length === 2 }
    ];

    // ==========================================================================
    //  【技能库】每个技能一个独立条目：只登记身份信息 + 指向它的实现函数。
    //  技能的实际实现是下方的同名函数（function 声明会提升，所以这里可以先引用）。
    //  技能标签 tags：
    //      锁定技 —— 条件满足时必须发动，不可放弃
    //      转换技 —— 拥有正反两面状态，发动后在两面之间切换（凤燎：阳/阴）
    //      限定技 —— 每局游戏只能发动一次
    //      持恒技 —— 常驻持续生效，不可被取消
    //      连招技 —— 需要按特定顺序使用牌才会触发（据陲：装备牌 → 锦囊牌）
    // ==========================================================================
    // ↓ 迁移期兜底：真正的数据源在 shared/data.js（window.EvoData）。
    //   下面的内联表只是 fallback，等下个提交再整段删除。
    const SKILLS_INLINE = {
        shabao:        { name: '沙包', general: '阴间阶梯', trigger: '当你死亡时', tags: ['持恒技'] },
        zhiJian:       { name: '质检', general: '阴间阶梯', trigger: '准备阶段 / 结束阶段：摸X张、出杀次数+X' },
        ziWen:         { name: '自問', general: '天林梅', trigger: '准备阶段 / 结束阶段（推心置腹）' },
        geDing:        { name: '格定', general: '天林梅', trigger: '出牌阶段 / 结束阶段：展示一张牌，手牌都当它使用' },
        shangShi:      { name: '上施', general: '天林梅', trigger: '每局第一次令角色进入濒死', tags: ['锁定技'] },
        xiaoYao:       { name: '逍遙', general: '令', trigger: '出牌阶段限一次（换座位 / 额外回合）' },
        zuiMeng:       { name: '醉夢', general: '令', trigger: '每轮限一次：其他角色出牌阶段开始时' },
        hanMo:         { name: '酣墨', general: '令', trigger: '使用【酒】时（含虚拟酒）' },
        tianDu:        { name: '天妒', general: '传说郭嘉', trigger: '准备阶段 / 判定后 / 有一名角色一次获得≥3张牌' },
        yiJi:          { name: '遗计', general: '传说郭嘉', trigger: '结束阶段 / 受到伤害后' },
        luanSuo:       { name: '鸾锁', general: '鸾凤',     trigger: '准备阶段', tags: ['锁定技'], apis: { snapshot: luanSuoSnapshot } },
        fengLiao:      { name: '凤燎', general: '鸾凤',     trigger: '使用仅指定1个目标的牌', tags: ['锁定技', '转换技'], apis: { trigger: triggerFengLiao } },
        kunYu:         { name: '鹍浴', general: '鸾凤',     trigger: '阵亡时', tags: ['锁定技'], apis: {} },
        tieSuo:        { name: '鸾索（虚拟铁索）', general: '鸾凤', trigger: '被锁定的手牌', apis: { isVirtual: isVirtualCard, isChain: isCardVirtualIronChain, use: useIronChain } },
        forbidDiscard: { name: '禁弃', general: '鸾凤',     trigger: '弃牌阶段/全场弃牌', apis: {} },

        kuangCi:       { name: '狂磁', general: '乐白易川', trigger: '开局 / 磁牌离开手牌区', tags: ['锁定技'], apis: { onCardLeaveHand: onMagneticCardLeaveHand } },
        huanWu:        { name: '奂舞', general: '乐白易川', trigger: '连续两次用牌命中条件', apis: { trigger: triggerHuanWu, run: runHuanWu } },

        xingHun:       { name: '星魂', general: '姜小弟',   trigger: '出牌阶段限一次', apis: { run: xingHun } },
        tianTao:       { name: '天涛', general: '姜小弟',   trigger: '回合结束时', tags: ['锁定技'], apis: { run: tianTao } },
        shenPei:       { name: '神霈', general: '姜小弟',   trigger: '濒死时', tags: ['限定技'], apis: { run: shenPei } },
        huiTian:       { name: '回天', general: '姜小弟',   trigger: '他人回合结束时', apis: { extraTurn: doHuiTianExtraTurn } },

        fu:            { name: '赋',   general: '乐曹植',   trigger: '开局标记 / 出牌', apis: { mark: markCardAsFu } },
        wenLan:        { name: '文澜', general: '乐曹植',   trigger: '每使用两张牌', tags: ['锁定技'], apis: { check: wenLanCheck } },

        feiHua:        { name: '飞花', general: '小白',     trigger: '开局 / 准备阶段', apis: {} },
        wanYe:         { name: '万叶', general: '小白',     trigger: '被其他角色指定为目标', tags: ['持恒技'], apis: { trigger: triggerWanYe } },
        zhu:           { name: '竹',   general: '小白',     trigger: '使用牌后（判定区有竹）', apis: { onCardUsed: triggerZhuOnUse, create: createZhu } },
        zhuLimit:      { name: '竹·手牌上限', general: '小白', trigger: '计算手牌上限时', apis: {} },
        cuiZhuJian:    { name: '翠竹剑', general: '小白',   trigger: '装备效果', apis: { create: createCuiZhuJian } },

        rangXing:      { name: '禳星', general: '祭风卧龙', trigger: '游戏开始时 / 累计扣减7点体力', tags: ['锁定技'], apis: { init: rangXingInit, onHpLost: notifyHpLost } },
        yueYin:        { name: '月隐', general: '祭风卧龙', trigger: '失去星时', tags: ['锁定技'], apis: { conditions: STAR_CONDITIONS } },
        fengQi:        { name: '风起', general: '祭风卧龙', trigger: '准备阶段 / 结束阶段', apis: { trigger: fengQiTrigger } },

        jinCui:        { name: '尽瘁', general: '武诸葛',   trigger: '游戏开始时 / 准备阶段', tags: ['锁定技'], apis: { init: jinCuiInit, prepare: jinCuiPrepare } },
        qingShi:       { name: '情势', general: '武诸葛',   trigger: '出牌阶段使用牌时（每种牌名每回合限一次）', apis: { onCardUsed: qingShiTry } },
        zhiZhe:        { name: '智哲', general: '武诸葛',   trigger: '出牌阶段（限定技）', tags: ['限定技'], apis: { run: zhiZhe } },

        guangYong:     { name: '犷勇', general: '威董卓',   trigger: '使用牌指定目标后', tags: ['锁定技'], apis: { onCardUsed: guangYongOnCardUsed } },
        juChui:        { name: '据陲', general: '威董卓',   trigger: '装备牌之后使用锦囊牌（连招）', tags: ['连招技'], apis: { onCardUsed: juChuiOnCardUsed } },

        wangSe:        { name: '望色', general: '409',      trigger: '唯一目标指向时', tags: ['锁定技'], apis: { onCardUsed: wangSeOnCardUsed } },
        quanKong:      { name: '權空', general: '409',      trigger: '使用/打出牌结算后，类别与上一张不同（看3张，{将此牌插于其中任意位置}；牌名本回合获得过则弃置，每弃置2张摸1张）', tags: ['锁定技'], apis: { onCardUsed: quanKongOnPlayed } },
        ziJin:         { name: '子衿', general: '409',      trigger: '准备阶段（其他角色可献图；{立约对象不献图则对其无次数/距离限制}）', apis: { prepare: p409Prepare } },
        junTu:         { name: '君途', general: '409',      trigger: '望色与權空都失效后（立即手牌上限+2；下回合删花括号效果）' },

        kuangHua:      { name: '狂化', general: '程浩志',   trigger: '开局跳过前位角色 / 距离1的角色结束阶段 / 决斗伤害 / 受伤', tags: ['锁定技'], apis: { onTurnEnd: kuangHuaOnTurnEnd, onDuelDamage: kuangHuaOnDuelDamage, onDamaged: kuangHuaOnDamaged } },
        shuJue:        { name: '鼠掘', general: '程浩志',   trigger: '出牌阶段指定目标 / 出牌阶段结束', tags: ['锁定技'], apis: { onCardUsed: shuJueOnCardUsed, onPlayEnd: shuJueOnPlayEnd } },
        xianShen:      { name: '献身', general: '程浩志',   trigger: '其他角色的准备阶段（翻面次数≥3，限定技）', tags: ['限定技'], apis: { run: xianShenTry } },

        panXing:       { name: '判行', general: 'zzk',      trigger: '每回合结束阶段（三转换技：阳/阴/乾）', tags: ['转换技'], apis: { onTurnEnd: panXingOnTurnEnd } },
        mingHong:      { name: '明洪', general: 'zzk',      trigger: '因判行受到伤害/摸牌/进行回合后', tags: ['锁定技'], apis: { offer: mingHongOffer } },
        boLie:         { name: '搏烈', general: 'zzk',      trigger: '蓄力技（2/2）：结束阶段蓄力；消耗1点（他人用牌时）/ 消耗2点（出牌阶段，不失去体力）', tags: ['持恒技'], apis: { charge: boLieCharge, negate: boLieTryNegateCard, spend2: boLieSpendTwo } },

        longTeng:      { name: '龙腾', general: '陈中江',   trigger: '每个准备阶段（含其他角色的准备阶段）：摸牌直到手牌出现相同点数', tags: ['锁定技'], apis: { trigger: longTengTrigger } },
        qingSong:      { name: '清颂', general: '陈中江',   trigger: '指定唯一目标时', tags: ['锁定技'], apis: { onCardUsed: qingSongOnCardUsed } },
        jiJiao:        { name: '极剿', general: '陈中江',   trigger: '主动：出牌阶段把一张牌当无距离/次数的【杀】（每回合限一次）／被动：需要出【闪】时询问是否当【闪】打出（弃使用者两张牌）', apis: { run: jiJiao, askShan: requestJiJiaoShan } },
        mingDang:      { name: '明荡', general: '陈中江',   trigger: '极剿次数为奇数且清颂失效时', tags: ['锁定技'], apis: { check: mingDangCheck } },

        zhanYue:       { name: '斩月', general: 'sp神关羽', trigger: '使用【杀】指定唯一目标时（结算前询问）', apis: { beforeSha: zhanYueTryOnSha } },
        fengTian:      { name: '封天', general: 'sp神关羽', trigger: '其他角色的回合开始时', apis: { onTurnStart: fengTianOnTurnStart } },

        chouZhi:       { name: '仇志', general: '妖沈烬',   trigger: '准备阶段获得三个使命技 / 结束阶段失去它们并受火焰伤害 / 造成或受到火焰伤害时每点摸一张牌', tags: ['持恒技'], apis: { prepare: shenJinPrepare, endPhase: shenJinEndPhase, lose: shenJinLoseSkills } },
        ranLie:        { name: '燃烈', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）：目标弃任意张，你摸其手牌数张再弃三张；成功：三张花色均不同 → 1点火焰伤害并摸两张', apis: { run: ranLie } },
        yanFeng:       { name: '炎锋', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）：互相对对方使用同一牌名；成功：令任意名角色横置，再对任意名造成1点火焰伤害', apis: { run: yanFeng } },
        jueYan:        { name: '绝焰', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）', apis: { run: jueYan } },

        tuiBei:        { name: '推碑', general: '狸逝冥',   trigger: '一名角色的回合开始前（限定技）：摸两张牌并跳过其回合', tags: ['限定技'], apis: { onTurnStart: tuiBeiTry, onDamaged: tuiBeiOnDamaged } },
        weiShui:       { name: '渭水', general: '狸逝冥',   trigger: '受到有来源伤害且手牌>2时（锁定技）：给伤害者2张牌免除伤害并获得标记', tags: ['锁定技'], apis: { onDamaged: weiShuiTry, onCardUsed: weiShuiOnUse } },
        duoWei:        { name: '夺位', general: '狸逝冥',   trigger: '出牌阶段：令一名角色获得"渭水"并对其造成1点伤害', apis: { run: duoWei } },

        chuiFeng:      { name: '吹锋', general: '曹秀康',   trigger: '出牌阶段每牌名限一次：把一张牌当任意非延时锦囊牌使用并判定', apis: { run: chuiFeng } },
        touSong:       { name: '投颂', general: '曹秀康',   trigger: '每使用两张类别不同的牌时（移志技：昔/今）', tags: ['锁定技'], apis: { onCardUsed: touSongOnCardUsed, onSelfDamage: touSongYiZhi } },

        shenZhan:      { name: '神粘', general: '异沈烬',   trigger: '回合外每回合首次被牌指定为目标时', tags: ['锁定技'], apis: { onTargeted: shenZhanTry } },
        shenHe:        { name: '神喝', general: '异沈烬',   trigger: '每回合每种花色首次使用牌时（四转换技：阳/阴/乾/坤）', tags: ['锁定技', '转换技'], apis: { onCardUsed: shenHeOnCardUsed } },
        shenWei:       { name: '神味', general: '异沈烬',   trigger: '每回合结束阶段：视为使用一张本回合进过弃牌堆的牌名', tags: ['锁定技'], apis: { endPhase: shenWeiEndPhase } },
        shenDuo:       { name: '神夺', general: '异沈烬',   trigger: '准备阶段获得当前回合角色两张牌，结束阶段交还两张', tags: ['锁定技'], apis: { prepare: shenDuoPrepare, endPhase: shenDuoEndPhase } },
        shenSha:       { name: '神杀', general: '异沈烬',   trigger: '你的【杀】结算后按 5-本回合进弃牌堆花色数 追加结算', tags: ['锁定技'], apis: { afterSha: shenShaAfter } },
        shenShe:       { name: '神摄', general: '异沈烬',   trigger: '指定目标时：上限比你低则夺牌失上限，否则其摸两张你增加上限', tags: ['锁定技'], apis: { onTargeted: shenSheOnTargeted } },
        shenXuan:      { name: '神旋', general: '异沈烬',   trigger: '指定唯一目标后：若上一张牌的目标含其"上家"，对其造成1点伤害', tags: ['锁定技'], apis: { onTargeted: shenXuanOnTargeted } },
        shenTi:        { name: '神啼', general: '异沈烬',   trigger: '体力变动时按 体力 mod 8 触发对应效果', tags: ['锁定技'], apis: { onHpChange: shenTiCheck } },
        lanShi:        { name: '揽士', general: '老靳',   trigger: '回合开始时记录手牌数；手牌少于记录时重新记录并获得一名角色一张牌、摸本回合发动次数张牌并令其上限+1；受伤时令来源加等量上限', tags: ['锁定技'] },
        siLie:         { name: '死猎', general: '老靳',   trigger: '有角色上限变化时，可视为对其使用杀；造成伤害得X张非伤害牌，否则得X张伤害牌（最多7张）', tags: ['锁定技'] },
        fanTian:       { name: '反天', general: '老靳',   trigger: '被角色指定为唯一目标时，可与牌堆顶拼点：赢则取消目标并造成1点伤害，否则受到1点伤害，输时可继续此流程', tags: ['锁定技'] },
        baiLian:       { name: '白莲', general: '野心家林梅', trigger: '锁定技：你的杀只能当无中生有或桃使用', tags: ['锁定技'] },
        yaoWu:         { name: '耀武', general: 'SR华雄', trigger: '回合开始阶段 / 出牌阶段限X次（X为你的体力）' },
        yangWei:       { name: '揚威', general: 'SR华雄', trigger: '每回合限一次，其他角色受到【杀】或【决斗】伤害后' },
        SR:            { name: 'SR', general: 'SR华雄', trigger: '锁定技：初始手牌7张，摸牌阶段摸3张', tags: ['锁定技'] },
        lingXin:       { name: '灵心', general: '传说黄月英', trigger: '当你使用锦囊牌时，可以摸一张牌并从牌堆随机获得一张基本牌；以此法获得的基本牌无次数限制且不计入手牌上限' },
        jiQiao:        { name: '机巧', general: '传说黄月英', trigger: '锁定技：使用锦囊牌无距离限制且不能被其他角色响应；摸牌阶段开始时从牌堆获得牌名不同的普通锦囊牌各一张', tags: ['锁定技'] },
        naoTian:       { name: '闹天', general: '孙悟空', trigger: '限定技：准备阶段开始前，在接下来每个阶段选未选择过的一项执行（1获得X+1张桃/2获得X+1张酒/3蟠桃仙酿/4受伤/5弃牌翻面，X为次序且最多3），结束后获得铜头、金睛、金箍', tags: ['限定技'] },
        tongTou:       { name: '铜头', general: '孙悟空', trigger: '锁定技：受到伤害或失去体力时改为摸一张牌并标记之；出牌阶段结束时重铸所有带标记手牌并摸等量张牌', tags: ['锁定技'] },
        jinJing:       { name: '金睛', general: '孙悟空', trigger: '被指定为目标时观看其手牌并展示一张（选没展示过的）；准备阶段选一项：摸X张牌或弃置场上所有展示过的牌，结束阶段执行另一项' },
        jinGu:         { name: '金箍', general: '孙悟空', trigger: '锁定技：你使用牌时二选一：1此牌结算已损失体力次（至少1次）；2摸已损失体力张牌（此牌正常结算一次）；使用体力张牌后回合结束（跳过剩余阶段）', tags: ['锁定技'] }
    };

    const SKILLS = (typeof window !== 'undefined' && window.EvoData && window.EvoData.SKILLS) || SKILLS_INLINE;

    // ==========================================================================
    //  【武将表】唯一数据源：显示名、体力上限、以及"我这个武将调用哪些技能"。
    //  改武将 / 换技能组合，只需要改这张表。
    //  art: 武将牌立绘图片路径（可选）；会自动裁剪铺满卡面，尺寸随意，不用手动切图。
    // ==========================================================================
    const GENERALS_INLINE = {
        '白板':     { name: '白板',          hp: 4, skills: [] },
        // 内部 id 仍沿用 '鸾凤'（代码里 isGeneral、AI 分流都用它），只是显示名改成了神庞统
        '鸾凤':     { name: '神庞统',        hp: 1, skills: ['luanSuo', 'fengLiao', 'kunYu', 'tieSuo', 'forbidDiscard'], art: '神庞统.png' },
        '乐白易川': { name: '乐白易川',      hp: 3, skills: ['kuangCi', 'huanWu'], art: '乐白易川.jpg' },
        '姜小弟':   { name: '姜小弟',        hp: 4, skills: ['xingHun', 'tianTao', 'shenPei', 'huiTian'], art: '姜小弟.png' },
        '乐曹植':   { name: '乐曹植',        hp: 3, skills: ['fu', 'wenLan'], art: '乐曹植.png' },
        '小白':     { name: '小白',          hp: 3, skills: ['feiHua', 'wanYe', 'zhu', 'zhuLimit', 'cuiZhuJian'], art: '小白.png' },
        '祭风卧龙': { name: '祭风卧龙',      hp: Infinity, skills: ['rangXing', 'yueYin', 'fengQi'], art: '祭风卧龙.png' },
        // startHp：初始体力（不写就等于上限）；武诸葛是 4/7
        '武诸葛':   { name: '武诸葛',        hp: 7, startHp: 4, skills: ['jinCui', 'qingShi', 'zhiZhe'], art: '武诸葛.png' },
        '威董卓':   { name: '威董卓',        hp: 6, skills: ['guangYong', 'juChui'], art: '威董卓.png' },
        '409':      { name: '409',           hp: 3, skills: ['wangSe', 'quanKong', 'ziJin', 'junTu'], art: '409.png' },
        '程浩志':   { name: '程浩志',        hp: 7, startHp: 6, skills: ['kuangHua', 'shuJue', 'xianShen'], art: '程浩志.png' },
        'zzk':      { name: 'zzk',           hp: 4, skills: ['panXing', 'mingHong', 'boLie'], art: 'zzk.png' },
        '陈中江':   { name: '陈中江',        hp: 3, skills: ['longTeng', 'qingSong', 'jiJiao', 'mingDang'], art: '陈中江.png' },
        'sp神关羽': { name: 'sp神关羽',      hp: 4, skills: ['zhanYue', 'fengTian'], art: 'sp神关羽.png' },
        '妖沈烬':   { name: '妖沈烬',        hp: 6, skills: ['chouZhi'], art: '妖沈烬.png' },
        '狸逝冥':   { name: '狸逝冥',        hp: 4, skills: ['tuiBei', 'weiShui', 'duoWei'], art: '狸逝冥.png' },
        '曹秀康':   { name: '曹秀康',        hp: 4, skills: ['chuiFeng', 'touSong'], art: '曹秀康.png' },
        '异沈烬':   { name: '异沈烬',        hp: 10, skills: ['shenZhan', 'shenHe', 'shenWei', 'shenDuo', 'shenSha', 'shenShe', 'shenXuan', 'shenTi'], art: '异沈烬.png' },
        '天林梅':   { name: '天林梅',      hp: 3, skills: ['ziWen', 'geDing', 'shangShi'], art: '天林梅.png' },
        '阴间阶梯': { name: '阴间阶梯',    hp: 4, skills: ['shabao', 'zhiJian'], art: '阴间阶梯.svg' },
        '令':       { name: '令',          hp: 3, skills: ['xiaoYao', 'zuiMeng', 'hanMo'], art: '令.png' },
        '传说郭嘉': { name: '传说郭嘉',      hp: 3, skills: ['tianDu', 'yiJi'], art: '传说郭嘉.png' },
        '老靳':     { name: '老靳',        hp: 4, skills: ['lanShi', 'siLie', 'fanTian'], art: '老靳.jpg' },
        '野心家林梅': { name: '野心家林梅', hp: 4, skills: ['baiLian'], art: '天林梅.png' },
        'SR华雄':   { name: 'SR华雄', hp: 5, skills: ['yaoWu', 'yangWei', 'SR'], art: 'SR华雄.jpg' },
        '传说黄月英': { name: '传说黄月英', hp: 3, skills: ['lingXin', 'jiQiao'], art: '传说黄月英.jpg' },
        '孙悟空':   { name: '孙悟空', hp: 5, skills: ['naoTian'], art: '孙悟空.jpg' }
    };

    const GENERALS = (typeof window !== 'undefined' && window.EvoData && window.EvoData.GENERALS) || GENERALS_INLINE;

    // 体力文本 / 武将定义 / 技能查询（hasSkill 等）已迁至 shared/rules-core.js
    if (!window.EvoRules) throw new Error('缺少 shared/rules-core.js（请与 evosha.html 放在同一目录）');
    const { hpText, generalDef, skillsOf, hasSkill, isGeneral, skillTags, hasSkillTag, skillsWithTagsOf } = window.EvoRules;

    // 场上持有该技能的角色（沿用原来的 find 语义：只找第一个活着的）
    function findSkillHolder(skillId) { return players.find(p => p.isAlive && hasSkill(p, skillId)); }

    // 装载自检：武将表引用了不存在的技能时，只在控制台提示，不影响游戏
    (function checkSkillTables() {
        Object.keys(SKILLS).forEach(id => {
            if (!SKILLS[id].general) console.warn('[技能库] 技能缺少所属武将:', id);
            else if (!GENERALS[SKILLS[id].general]) console.warn('[技能库] 技能的所属武将不在武将表里:', id, SKILLS[id].general);
        });
        Object.keys(GENERALS).forEach(g => {
            GENERALS[g].skills.forEach(id => { if (!SKILLS[id]) console.warn('[武将表] 引用了不存在的技能:', g, id); });
        });
    })();

    let pauseCount = 0;
    let pausedCallbacks = [];
    let gameEpoch = 0;   // 对局编号：新开一局时递增，让上一局遗留的延时回调全部作废
    let cardUidSeq = 0;   // 卡牌 uid 自增序列（stampUid 用）

    function pauseGame() { if (fastSimMode) return; pauseCount++; updateActionButtons(); }
    function resumeGame() {
        if (fastSimMode) return;
        pauseCount = Math.max(0, pauseCount - 1);
        if (pauseCount === 0) {
            const pending = pausedCallbacks.slice();
            pausedCallbacks = [];
            pending.forEach(item => setTimeout(item.fn, 0));
        }
        updateActionButtons();
    }

    // 本地（单机）计时实现：暂停时会进队列，resume 后再跑
    function gameSetTimeoutLocal(fn, delay) {
        const epoch = gameEpoch;   // 新开一局后，旧对局的延时回调直接作废
        const wrapped = () => {
            if (epoch !== gameEpoch) return;
            if (pauseCount > 0) { pausedCallbacks.push({ fn: wrapped }); return; }
            fn();
        };
        return setTimeout(wrapped, delay);
    }

    // 全项目统一的"延迟执行"入口：所有 119 处调用点保持不变，内部转到 io.after
    function gameSetTimeout(fn, delay) { return io.after(delay, fn); }
    
    function buildDeck() {
        const deck = [];
        const addCards = (name, suitPoints, type = 'basic', subType = null) => {
            suitPoints.forEach(sp => { const [suit, point] = sp; deck.push({ name, suit, point, type, subType, color: (suit === '♥' || suit === '♦') ? 'red' : 'black', magnetic: false, isFu: false, fu: null }); });
        };
        addCards('杀', [['♠','7'],['♠','8'],['♠','8'],['♠','9'],['♠','9'],['♠','10'],['♠','10'],['♣','2'],['♣','3'],['♣','4'],['♣','5'],['♣','6'],['♣','7'],['♣','8'],['♣','8'],['♣','9'],['♣','9'],['♣','10'],['♣','10'],['♣','J'],['♣','J'],['♥','10'],['♥','10'],['♥','J'],['♦','6'],['♦','7'],['♦','8'],['♦','9'],['♦','10'],['♦','K']]);
        addCards('火杀', [['♥','4'],['♥','7'],['♥','10'],['♦','4'],['♦','5']]);
        addCards('雷杀', [['♠','4'],['♠','5'],['♠','6'],['♠','7'],['♠','8'],['♣','5'],['♣','6'],['♣','7'],['♣','8']]);
        addCards('闪', [['♥','2'],['♥','2'],['♥','K'],['♥','8'],['♥','9'],['♥','J'],['♥','Q'],['♦','2'],['♦','2'],['♦','3'],['♦','4'],['♦','5'],['♦','6'],['♦','7'],['♦','8'],['♦','9'],['♦','10'],['♦','J'],['♦','J'],['♦','6'],['♦','7'],['♦','8'],['♦','10'],['♦','J']]);
        addCards('桃', [['♥','3'],['♥','4'],['♥','5'],['♥','6'],['♥','6'],['♥','7'],['♥','8'],['♥','9'],['♥','Q'],['♦','2'],['♦','3'],['♦','Q']]);
        addCards('酒', [['♠','3'],['♠','9'],['♣','3'],['♣','9'],['♦','9']]);
        addCards('决斗', [['♠','A'],['♣','A'],['♦','A']], 'trick');
        addCards('过河拆桥', [['♠','3'],['♠','4'],['♠','Q'],['♣','3'],['♣','4'],['♥','Q']], 'trick');
        addCards('顺手牵羊', [['♠','3'],['♠','4'],['♠','J'],['♦','3'],['♦','4']], 'trick');
        addCards('无中生有', [['♥','7'],['♥','8'],['♥','9'],['♥','J']], 'trick');
        addCards('借刀杀人', [['♣','Q'],['♣','K']], 'trick');
        addCards('无懈可击', [['♠','J'],['♠','K'],['♣','Q'],['♣','K'],['♥','A'],['♦','Q']], 'trick');
        addCards('南蛮入侵', [['♠','7'],['♠','K'],['♣','7']], 'trick');
        addCards('万箭齐发', [['♥','A']], 'trick');
        addCards('桃园结义', [['♥','A']], 'trick');
        addCards('五谷丰登', [['♥','3'],['♥','4']], 'trick');
        addCards('火攻', [['♥','2'],['♥','3'],['♦','Q']], 'trick');
        addCards('铁索连环', [['♠','J'],['♠','Q'],['♠','K'],['♣','10'],['♣','J'],['♣','Q'],['♣','K']], 'trick');
        addCards('乐不思蜀', [['♠','6'],['♣','6'],['♥','6']], 'trick');
        addCards('兵粮寸断', [['♠','10'],['♣','4']], 'trick');
        addCards('闪电', [['♠','A'],['♥','Q']], 'trick');
        addCards('诸葛连弩', [['♣','A'],['♦','A']], 'equip', 'weapon');
        addCards('青釭剑', [['♠','6']], 'equip', 'weapon');
        addCards('雌雄双股剑', [['♠','2']], 'equip', 'weapon');
        addCards('寒冰剑', [['♠','2']], 'equip', 'weapon');
        addCards('古锭刀', [['♠','A']], 'equip', 'weapon');
        addCards('青龙偃月刀', [['♠','5']], 'equip', 'weapon');
        addCards('丈八蛇矛', [['♠','Q']], 'equip', 'weapon');
        addCards('贯石斧', [['♦','5']], 'equip', 'weapon');
        addCards('方天画戟', [['♦','Q']], 'equip', 'weapon');
        addCards('麒麟弓', [['♥','5']], 'equip', 'weapon');
        addCards('朱雀羽扇', [['♦','A']], 'equip', 'weapon');
        addCards('八卦阵', [['♠','2'],['♣','2']], 'equip', 'armor');
        addCards('仁王盾', [['♣','2']], 'equip', 'armor');
        addCards('藤甲', [['♠','2'],['♣','2']], 'equip', 'armor');
        addCards('白银狮子', [['♣','A']], 'equip', 'armor');
        addCards('绝影', [['♠','5']], 'equip', '+1');
        addCards('的卢', [['♣','5']], 'equip', '+1');
        addCards('爪黄飞电', [['♥','K']], 'equip', '+1');
        addCards('大宛', [['♠','K']], 'equip', '-1');
        addCards('紫骍', [['♦','K']], 'equip', '-1');
        addCards('骅骝', [['♦','K']], 'equip', '-1');
        addCards('赤兔', [['♥','5']], 'equip', '-1');
        deck.forEach(stampUid);   // 每张牌一个稳定 uid（联机传牌用；对象引用照旧可用）
        return deck;
    }
    // 给牌打上全局唯一 id（幂等）。联机后"牌"一律用 uid 传输，不再靠对象同一性。
    function stampUid(card) {
        if (card && !card.uid) card.uid = 'c' + (++cardUidSeq);
        return card;
    }
    // 按 uid 在所有区域里找牌（供联机 intent 只用 uid 的场景；当前单机版尚未使用）
    function findCardByUid(uid) {
        if (!uid) return null;
        for (let i = 0; i < players.length; i++) {
            const pp = players[i];
            if (!pp) continue;
            const inHand = (pp.hand || []).find(c => c && c.uid === uid);
            if (inHand) return inHand;
            if (pp.equipment) {
                const eq = ['weapon', 'armor', 'jia1', 'jian1'].map(s => pp.equipment[s]).find(c => c && c.uid === uid);
                if (eq) return eq;
            }
            const inJudge = (pp.judgeArea || []).find(c => c && c.uid === uid);
            if (inJudge) return inJudge;
        }
        return (discardPile || []).find(c => c && c.uid === uid) || (deckPile || []).find(c => c && c.uid === uid) || null;
    }
    // 游戏外牌：竹
    function createZhu() {
        const suits = ['♠','♣','♥','♦'];
        const points = ['A','2','3','4','5','6','7','8','9','10','J','Q','K'];
        return stampUid({ name: '竹', suit: suits[Math.floor(io.rng()*4)], point: points[Math.floor(io.rng()*13)], type: 'zhu', isZhu: true, magnetic: false, isFu: false, fu: null });
    }
    // 游戏外牌：翠竹剑
    function createCuiZhuJian() {
        return stampUid({ name: '翠竹剑', suit: '♥', point: '9', type: 'equip', subType: 'weapon', color: 'red', isCuiZhu: true, magnetic: false, isFu: false, fu: null });
    }
    // 判断牌是否为竹
    function isZhuCard(card) { return card && card.isZhu; }

    // ============ 技能的"开局初始化"实现（由武将表调用） ============
    // 【技能·狂磁】开局：初始手牌全部获得磁标记
    function kuangCiInit(player) {
        if (!player || !hasSkill(player, 'kuangCi')) return;
        player.hand.forEach(c => { c.magnetic = true; });
        log(`${player.name} 的初始手牌获得磁标记`);
    }
    // 【技能·赋】开局：初始手牌全部获得赋标记并随机赋名
    function fuInit(player) {
        if (!player || !hasSkill(player, 'fu')) return;
        player.hand.forEach(c => {
            c.isFu = true;
            const candidates = FU_CANDIDATES.filter(n => n !== c.name);
            c.fu = candidates[Math.floor(io.rng() * candidates.length)];
        });
        log(`${player.name} 的初始手牌获得赋标记并随机赋名`);
    }
    // 【技能·飞花】开局：将【翠竹剑】置入武器栏
    function feiHuaInit(player) {
        if (!player || !hasSkill(player, 'feiHua')) return;
        player.equipment.weapon = createCuiZhuJian();
        log(`${player.name} 发动飞花，将【翠竹剑】置入武器栏`);
    }

    // ======================= 祭风卧龙 =======================
    // 【技能·禳星】游戏开始时获得 7 枚星
    function rangXingInit(player) {
        if (!player || !hasSkill(player, 'rangXing')) return;
        player.starCount = 7;
        player.hpLossAccum = 0;
        log(`${player.name} 发动【禳星】，获得 7 枚星`);
    }

    // 体力被扣减的统一通知入口：累计每满 7 点 → 失去一枚星
    function notifyHpLost(player, amount, ctx) {
        if (!player || !amount || amount <= 0) return;
        if (!hasSkill(player, 'rangXing')) return;
        player.hpLossAccum = (player.hpLossAccum || 0) + amount;
        while (player.hpLossAccum >= 7 && player.starCount > 0) {
            player.hpLossAccum -= 7;
            loseStar(player, ctx);
        }
        refreshUI();
    }

    // 失去一枚星：按 1 → 7 的顺序失去，并由【月隐】判定本次是否免伤
    function loseStar(player, ctx) {
        player.starCount -= 1;
        const lostIndex = 7 - player.starCount;   // 第 1 次失去的是 1 号星
        const cond = STAR_CONDITIONS[lostIndex - 1];
        log(`${player.name} 累计扣减满 7 点体力，失去第 ${lostIndex} 枚星（剩余 ${player.starCount} 枚）`);
        if (cond && cond.check(player, ctx)) {
            log(`月隐：${lostIndex} 号星条件【${cond.text}】满足，本次不造成雷电伤害`);
        } else {
            log(`月隐：${lostIndex} 号星条件【${cond ? cond.text : '无'}】未满足，造成 7 点雷电伤害（随机分配）`);
            rangXingThunder(player);
        }
        if (player.starCount <= 0) {
            player.maxHp = 3;
            if (!isFinite(player.hp) || player.hp > 3) player.hp = 3;
            log(`${player.name} 失去全部星，体力上限变为 3`);
        }
        refreshUI();
    }

    // 7 点雷电伤害随机分配给其他角色（每点独立走统一伤害流程）
    function rangXingThunder(player) {
        for (let i = 0; i < 7; i++) {
            const others = players.filter(p => p.isAlive && p.id !== player.id);
            if (others.length === 0) return;
            const target = others[Math.floor(io.rng() * others.length)];
            doDamage(target, 1, 'thunder', player);
        }
    }

    // 选目标：人类弹窗，AI 随机
    function pickTargetFor(user, candidates, title) {
        return new Promise(res => {
            if (!candidates || candidates.length === 0) { res(null); return; }
            if (!user || !user.isHuman) { res(aiBestEnemy(user, c => candidates.indexOf(c) >= 0) || candidates[0]); return; }
            requestHumanChoice(title, candidates.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
        });
    }

    // 【技能·风起】准备阶段 / 结束阶段：视为使用一张普通锦囊牌
    function fengQiTrigger(player, whenLabel) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'fengQi')) { resolve(); return; }
            const pickName = () => new Promise(res => {
                if (!player.isHuman) { const fqPri = ['无中生有', '桃', '杀', '决斗', '火攻', '顺手牵羊', '过河拆桥', '乐不思蜀', '兵粮寸断', '铁索连环', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义', '借刀杀人']; res(fqPri.find(n => FENG_QI_TRICKS.indexOf(n) !== -1) || FENG_QI_TRICKS[0]); return; }
                // 统一询问（联机/单机同一条路）
                const opts = FENG_QI_TRICKS.map(n => ({ label: n, value: n }));
                opts.push({ label: '不发动', value: null });
                requestHumanChoice(`${whenLabel} · 风起：视为使用一张普通锦囊（不消耗手牌）`, opts)
                    .then(v => res(v || null));
            });
            pickName().then(name => {
                if (!name) { resolve(); return; }
                useVirtualTrick(player, name).then(() => resolve());
            });
        });
    }

    // 视为使用一张普通锦囊（不消耗手牌，效果复用各牌的既有结算函数）
    function useVirtualTrick(user, name, fromLabel) {
        return new Promise((resolve) => {
            const finish = () => { refreshUI(); resolve(); };
            log(`${user.name} 发动【${fromLabel || '风起'}】，视为使用【${name}】`);
            onCardUsed(user, false, { name: name, suit: '', point: '', type: 'trick', virtual: true }, []);
            const otherAlive = (extra) => players.filter(p => p.isAlive && p.id !== user.id && !pingDingBlocksTarget(user, p) && (!extra || extra(p)));
            if (name === '无中生有') {
                askWuxie('无中生有', user, user, 'positive').then(negated => {
                    if (!negated) { jinGuDraw2(user); log(`${user.name} 摸了 2 张牌`); }
                    finish();
                });
            } else if (name === '南蛮入侵') {
                resolveAreaEffect(user, '南蛮入侵').then(finish);
            } else if (name === '万箭齐发') {
                resolveAreaEffect(user, '万箭齐发').then(finish);
            } else if (name === '桃园结义') {
                useTaoYuan(user).then(finish);
            } else if (name === '五谷丰登') {
                useWuGu(user).then(finish);
            } else if (name === '决斗') {
                pickTargetFor(user, otherAlive(), `${fromLabel || '风起'}·决斗：选择目标`).then(t => {
                    if (!t) { finish(); return; }
                    askWuxie('决斗', t, user, 'negative').then(negated => {
                        if (negated) { finish(); return; }
                        resolveDuel(user, t).then(finish);
                    });
                });
            } else if (name === '火攻') {
                pickTargetFor(user, otherAlive(p => p.hand.length > 0), `${fromLabel || '风起'}·火攻：选择有手牌的目标`).then(t => {
                    if (!t) { finish(); return; }
                    useHuoGong(user, t).then(finish);
                });
            } else if (name === '过河拆桥' || name === '顺手牵羊') {
                const mode = (name === '顺手牵羊') ? 'snatch' : 'dismantle';
                const cands = otherAlive(p => p.hand.length + getAllEquipCards(p).length > 0);
                pickTargetFor(user, cands, `${fromLabel || '风起'}·${name}：选择目标`).then(t => {
                    if (!t) { finish(); return; }
                    fuHaiTryDraw(user, t);
                    askWuxie(name, t, user, 'negative').then(negated => {
                        if (negated) { finish(); return; }
                        pickTargetCard(user, t, mode).then(finish);
                    });
                });
            } else if (name === '借刀杀人') {
                pickTargetFor(user, otherAlive(p => !!p.equipment.weapon), `${fromLabel || '风起'}·借刀杀人：选择有武器的目标`).then(A => {
                    if (!A) { finish(); return; }
                    askWuxie('借刀杀人', A, user, 'negative').then(negated => {
                        if (negated) { finish(); return; }
                        useJieDao(user, A).then(finish);
                    });
                });
            } else if (name === '铁索连环') {
                const chainOne = (t) => new Promise(res => {
                    askWuxie('铁索连环', t, user, 'neutral').then(negated => { if (!negated) useIronChain(user, [t]); res(); });
                });
                const pickOne = (exclude) => pickTargetFor(user, players.filter(p => p.isAlive && exclude.indexOf(p) === -1 && !pingDingBlocksTarget(user, p)), '风起·铁索连环：选择目标');
                const finishChain = () => { luanFengDrawForIronChain(user); finish(); };
                pickOne([]).then(t1 => {
                    if (!t1) { finishChain(); return; }
                    fuHaiTryDraw(user, t1);
                    chainOne(t1).then(() => {
                        const askMore = () => new Promise(res => {
                            if (!user.isHuman) { res(false); return; }
                            requestHumanChoice('是否再选择一名铁索连环目标？', [{ label: '再选一名', value: true }, { label: '就这样', value: false }]).then(v => res(!!v));
                        });
                        askMore().then(more => {
                            if (!more) { finishChain(); return; }
                            pickOne([t1]).then(t2 => {
                                if (!t2) { finishChain(); return; }
                                fuHaiTryDraw(user, t2);
                                chainOne(t2).then(finishChain);
                            });
                        });
                    });
                });
            } else {
                finish();
            }
        });
    }

    // ======================= 武诸葛 =======================
    // 【技能·尽瘁】游戏开始时，将手牌摸至 7 张
    function jinCuiInit(player) {
        if (!player || !hasSkill(player, 'jinCui')) return;
        let added = 0;
        while (player.hand.length < 7) { const c = drawCard(); if (!c) break; player.hand.push(c); added++; }
        log(`${player.name} 发动【尽瘁】，手牌补至 ${player.hand.length} 张${added > 0 ? `（+${added}）` : ''}`);
    }

    // 通用：观看并重排牌堆顶 N 张（点两张直接交换），返回 Promise
    // 按客户端给的 uid 顺序把牌放回牌堆顶（order[0] 在最上面）
    function applyReorderTop(view, order, bottom, logPrefix) {
        const byUid = new Map(view.map(c => [c.uid, c]));
        const bottomCards = [];
        if (Array.isArray(bottom)) {
            bottom.forEach(u => { const c = byUid.get(u); if (c && bottomCards.indexOf(c) === -1) bottomCards.push(c); });
        }
        let ordered = view.filter(c => bottomCards.indexOf(c) === -1);
        if (Array.isArray(order) && order.length) {
            const picked = [];
            order.forEach(u => { const c = byUid.get(u); if (c && bottomCards.indexOf(c) === -1 && picked.indexOf(c) === -1) picked.push(c); });
            const rest = ordered.filter(c => picked.indexOf(c) === -1);
            ordered = picked.concat(rest);
        }
        for (let i = ordered.length - 1; i >= 0; i--) deckPile.push(ordered[i]);
        for (let i = bottomCards.length - 1; i >= 0; i--) deckPile.unshift(bottomCards[i]);
        updateDeckCount();
        log((logPrefix ? logPrefix + '：' : '') + '牌堆顶 ' + ordered.length + ' 张已重排' + (bottomCards.length ? `，${bottomCards.length} 张放到牌堆底` : ''));
        return ordered;
    }

    function reorderTopCards(count, title, allowBottom) {
        // 接缝：联机/无头引擎由客户端排序
        if (io.askOverride) {
            const view0 = [];
            for (let i = 0; i < count; i++) { const c = drawCard(); if (!c) break; view0.push(c); }
            if (view0.length === 0) return Promise.resolve();
            return io.askOverride('reorderTop', { title, top: view0.slice(), allowBottom: !!allowBottom })
                .then(ans => { applyReorderTop(view0, ans && ans.order, ans && ans.bottom, title.split('·')[0].trim()); });
        }
        return new Promise((resolve) => {
            const view = [];
            for (let i = 0; i < count; i++) { const c = drawCard(); if (!c) break; view.push(c); }
            if (view.length === 0) { resolve(); return; }
            pauseGame();
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            modal.style.minWidth = '620px';
            let picked = [];
            const toBottom = [];
            const render = () => {
                let html = `<h3>${title}</h3><p>点击两张牌直接交换位置（再点一次取消）；排好后点确认放回牌堆顶。${allowBottom ? '点击「↓ 到底」可把该牌放到牌堆底。' : ''}</p><div class="zone-label">牌堆顶 ${view.length} 张（左为最上）</div><div class="response-cards">`;
                view.forEach((c, i) => { html += `<div class="response-card rt-card" data-i="${i}">${c.suit}${c.point} ${c.name}${allowBottom ? ` <span class="rt-bottom" data-b="${i}">↓ 到底</span>` : ''}</div>`; });
                html += `</div>`;
                if (allowBottom && toBottom.length) {
                    html += `<div class="zone-label">牌堆底 ${toBottom.length} 张（左为最底；点击可移回牌堆顶）</div><div class="response-cards">`;
                    toBottom.forEach((c, i) => { html += `<div class="response-card rt-bottom-card" data-bi="${i}">${c.suit}${c.point} ${c.name}</div>`; });
                    html += `</div>`;
                }
                return html;
            };
            const syncSel = () => {
                modal.querySelectorAll('.rt-card').forEach(el => {
                    const on = picked.indexOf(parseInt(el.dataset.i)) !== -1;
                    if (on) el.classList.add('multi-selected'); else el.classList.remove('multi-selected');
                });
            };
            const redraw = () => { modal.innerHTML = render(); modal.appendChild(okBtn); bind(); syncSel(); };
            const bind = () => {
                modal.querySelectorAll('.rt-bottom').forEach(el => {
                    el.onclick = (ev) => {
                        ev.stopPropagation();
                        const i = parseInt(el.dataset.b);
                        if (isNaN(i) || !view[i]) return;
                        toBottom.push(view[i]);
                        view.splice(i, 1);
                        picked = [];
                        redraw();
                    };
                });
                modal.querySelectorAll('.rt-bottom-card').forEach(el => {
                    el.onclick = () => {
                        const i = parseInt(el.dataset.bi);
                        if (isNaN(i) || !toBottom[i]) return;
                        view.push(toBottom[i]);
                        toBottom.splice(i, 1);
                        picked = [];
                        redraw();
                    };
                });
                modal.querySelectorAll('.rt-card[data-i]').forEach(el => {
                    el.onclick = () => {
                        const i = parseInt(el.dataset.i);
                        const pos = picked.indexOf(i);
                        if (pos !== -1) { picked.splice(pos, 1); syncSel(); return; }
                        picked.push(i);
                        if (picked.length === 2) {
                            const a = picked[0], b = picked[1];
                            const tmp = view[a]; view[a] = view[b]; view[b] = tmp;
                            picked = [];
                            redraw();
                        } else syncSel();
                    };
                });
            };
            const okBtn = document.createElement('button');
            okBtn.textContent = '确认';
            okBtn.onclick = () => {
                modal.remove(); resumeGame();
                applyReorderTop(view.concat(toBottom), view.map(c => c.uid), toBottom.map(c => c.uid), title.split('·')[0].trim());
                resolve();
            };
            modal.innerHTML = render();
            modal.appendChild(okBtn);
            document.body.appendChild(modal);
            bind();
        });
    }

    // 【技能·尽瘁】准备阶段：体力=牌堆中点数7的牌数（至少1），再观看并重排牌堆顶X张
    function jinCuiPrepare(player) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'jinCui')) { resolve(); return; }
            const sevenCount = deckPile.filter(c => c.point === '7').length;
            const newHp = Math.min(player.maxHp, Math.max(1, sevenCount));
            const oldHp = player.hp;
            player.hp = newHp;
            log(`尽瘁：牌堆中点数 7 的牌共 ${sevenCount} 张，${player.name} 体力 ${hpText(oldHp)} → ${newHp}/${hpText(player.maxHp)}`);
            refreshUI();
            const X = Math.min(newHp, deckPile.length);
            if (X <= 0) { resolve(); return; }
            if (!player.isHuman) {
                // AI 尽瘁：尽量把低价值牌控到牌堆第 6、第 7 张（给敌人的牌），其余按价值从高到低
                const view = [];
                for (let i = 0; i < X; i++) { const c = drawCard(); if (!c) break; view.push(c); }
                if (view.length === 0) { resolve(); return; }
                const n = view.length;
                // 武诸葛自己下回合摸牌堆顶：伤害牌优先放牌堆顶给自己；低价值牌控到第 6、第 7 张给敌人
                let pool = view.slice();
                const arr = new Array(n).fill(null);
                const takeFromPool = (c) => { const k = pool.indexOf(c); if (k >= 0) pool.splice(k, 1); };
                const DMG_NAMES = ['杀', '火杀', '雷杀', '决斗', '火攻', '南蛮入侵', '万箭齐发'];
                const dmgSorted = pool.filter(c => DMG_NAMES.includes(c.name)).sort((a, b) => aiCardValue(b) - aiCardValue(a));
                const topN = Math.min(2, n);
                for (let i = 0; i < topN && dmgSorted.length > 0; i++) {
                    const c = dmgSorted.shift();
                    arr[i] = c; takeFromPool(c);
                }
                const lowTargets = n >= 7 ? [5, 6] : Array.from({ length: Math.min(2, n) }, (_, k) => n - Math.min(2, n) + k);
                const lows = pool.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b));
                let li = 0;
                lowTargets.forEach(idx => {
                    if (idx >= 0 && idx < n && arr[idx] === null && li < lows.length) {
                        const c = lows[li++];
                        arr[idx] = c; takeFromPool(c);
                    }
                });
                const restSorted = pool.slice().sort((a, b) => aiCardValue(b) - aiCardValue(a));
                let ri = 0;
                for (let i = 0; i < n; i++) if (arr[i] === null) arr[i] = restSorted[ri++] || view[i];
                for (let i = 0; i < n; i++) if (!arr[i]) arr[i] = view[i];
                if (gameMode === 'ai') {
                    aiDemoJinCui(view, arr).catch(() => {}).then(() => {
                        applyReorderTop(view, arr.map(c => c.uid), [], '尽瘁');
                        resolve();
                    });
                    return;
                }
                applyReorderTop(view, arr.map(c => c.uid), [], '尽瘁');
                resolve();
                return;
            }
            reorderTopCards(X, '尽瘁 · 观看并重排牌堆顶', true).then(() => resolve());
        });
    }

    // 【技能·情势】AI：本回合还能不能稳定再发动一次情势
    // （手里有另一组 ≥2 张同名且可用的牌，且该牌名本回合还没触发过情势）
    function aiQingShiCanAgain(player) {
        if (!player || player.qingShiDisabled) return false;
        const names = player.qingShiNames || [];
        const groups = {};
        for (const c of player.hand) {
            if (!c || c._zhiZheLocked) continue;
            if (names.indexOf(c.name) !== -1) continue;
            if (!canUseAsOriginal(player, c)) continue;
            groups[c.name] = (groups[c.name] || 0) + 1;
        }
        return Object.keys(groups).some(k => groups[k] >= 2);
    }

    // 【技能·情势】选项1 用的伤害加成（下一处伤害 +1）
    const QING_SHI_DAMAGE_CARDS = ['杀', '火杀', '雷杀', '决斗', '南蛮入侵', '万箭齐发', '火攻'];
    let qingShiBonus = false;

    // 【技能·情势】出牌阶段使用牌时触发（每种牌名每回合限一次）
    function qingShiTry(player, card) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'qingShi')) { resolve(); return; }
            if (currentPhase !== '出牌阶段') { resolve(); return; }
            if (!card || !card.name) { resolve(); return; }
            if (player.qingShiDisabled) { resolve(); return; }
            if (!player.qingShiNames) player.qingShiNames = [];
            if (player.qingShiNames.indexOf(card.name) !== -1) { resolve(); return; }
            const sameName = player.hand.filter(c => c !== card && c.name === card.name && canUseAsOriginal(player, c));
            if (sameName.length === 0) { resolve(); return; }
            player.qingShiNames.push(card.name);      // 本回合这个牌名已经问过了
            log(`情势：${player.name} 使用【${card.name}】且手牌中有同名牌，可发动情势`);
            const canBonus = QING_SHI_DAMAGE_CARDS.indexOf(card.name) !== -1;
            const options = [];
            if (canBonus) options.push({ label: '① 令此牌对一名目标伤害 +1', value: 1 });
            options.push({ label: '② 令任意名其他角色各摸一张牌', value: 2 });
            options.push({ label: '③ 摸三张牌，然后本技能本回合失效', value: 3 });
            const choose = () => new Promise(res => {
                if (!player.isHuman) {
                    const canAgain = aiQingShiCanAgain(player);
                    if (canBonus) res(canAgain ? 1 : 3);
                    else res(canAgain ? 0 : 3);
                    return;
                }
                requestHumanChoice(`情势【${card.name}】：选择一项（取消 = 不发动）`, options).then(v => res(v || 0));
            });
            choose().then(choice => {
                if (choice === 1) {
                    qingShiBonus = true;
                    log('情势：本张牌的伤害 +1');
                    resolve();
                } else if (choice === 2) {
                    const others = players.filter(p => p.isAlive && p.id !== player.id);
                    if (others.length === 0) { resolve(); return; }
                    const pick = () => new Promise(res => {
                        if (!player.isHuman) { res(others); return; }
                        const opts = others.map(p => ({ label: p.name, value: p }));
                        opts.push({ label: '★ 全部其他角色', value: 'all' });
                        requestHumanChoice('情势：选择哪些角色各摸一张牌', opts).then(v => {
                            if (v === 'all') res(others); else if (v) res([v]); else res([]);
                        });
                    });
                    pick().then(targets => {
                        targets.forEach(t => { const c = drawCard(); if (c) t.hand.push(c); log(`情势：${t.name} 摸一张牌`); });
                        refreshUI(); resolve();
                    });
                } else if (choice === 3) {
                    for (let i = 0; i < 3; i++) { const c = drawCard(); if (c) player.hand.push(c); }
                    player.qingShiDisabled = true;
                    log('情势：摸 3 张牌，本技能本回合失效');
                    refreshUI(); resolve();
                } else {
                    resolve();
                }
            });
        });
    }

    // 【技能·智哲】AI 选牌：按优先级只复制可用的指定牌名，都没有则不发动（无中生有权重调低）
    const AI_ZHI_ZHE_ORDER = ['万箭齐发', '南蛮入侵', '顺手牵羊', '火攻', '过河拆桥', '无中生有'];
    function aiZhiZheChoice(self) {
        for (const name of AI_ZHI_ZHE_ORDER) {
            const c = self.hand.find(x => x.name === name && canUseAsOriginal(self, x));
            if (c) return c;
        }
        return null;
    }

    // 【技能·智哲】限定技：复制一张手牌（从游戏外获得同名牌）
    function zhiZhe() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'zhiZhe')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.usedZhiZhe) { log('智哲本局已发动过'); return; }
        if (self.hand.length === 0) { log('智哲：没有手牌可复制'); return; }
        const pick = () => new Promise(res => {
            if (!self.isHuman) {
                const chosen = aiZhiZheChoice(self);
                if (gameMode === 'ai' && chosen) {
                    aiDemoChoiceCard('智哲：选择一张手牌复制（从游戏外获得同名牌）', self.hand, chosen)
                        .catch(() => {}).then(() => res(chosen));
                } else res(chosen);
                return;
            }
            requestHumanChoice('智哲：选择一张手牌复制（从游戏外获得同名牌）', self.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || null));
        });
        pick().then(src => {
            if (!src) return;
            self.usedZhiZhe = true;
            const copy = {
                name: src.name, suit: src.suit, point: src.point, type: src.type, subType: src.subType,
                color: src.color, magnetic: false, isFu: false, fu: null,
                _zhiZheCopy: true, _zhiZheOwner: self.id
            };
            self.hand.push(copy);
            log(`智哲：${self.name} 复制了【${src.name}】，此牌使用/打出后会收回手牌`);
            refreshUI();
        });
    }

    // ======================= 威董卓 =======================
    const CARD_TYPE_NAMES = { basic: '基本牌', trick: '锦囊牌', equip: '装备牌' };
    function typeName(t) { return CARD_TYPE_NAMES[t] || t; }

    // 【技能·犷勇】使用牌指定目标后
    function guangYongOnCardUsed(player, isSelfTarget, targetIds) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'guangYong')) { resolve(); return; }
            const otherIds = Array.isArray(targetIds) ? targetIds.filter(id => id !== player.id) : [];
            // ① 指定自己为目标 → 摸一张牌 + 体力上限 +1（最多 8）
            if (isSelfTarget) {
                const c = drawCard(); if (c) player.hand.push(c);
                let up = false;
                if (player.maxHp < 8) { player.maxHp += 1; up = true; }
                log(`犷勇：${player.name} 以自己为目标，摸一张牌${up ? '，体力上限+1' : '（体力上限已达 8）'}（上限 ${player.maxHp}）`);
                refreshUI();
            }
            // ② 指定其他角色为目标 → 获得其中一个目标的一张牌；不满血则体力上限 -1（最少 1）
            if (otherIds.length === 0) { resolve(); return; }
            const others = otherIds.map(id => players[id]).filter(p => p && p.isAlive);
            if (others.length === 0) { resolve(); return; }
            const chooseTarget = () => new Promise(res => {
                if (others.length === 1) { res(others[0]); return; }
                if (!player.isHuman) { res(aiBestEnemy(player, p => others.indexOf(p) >= 0) || others[0]); return; }
                requestHumanChoice('犷勇：选择一个目标，获得其一张牌', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || others[0]));
            });
            chooseTarget().then(t => {
                let got = null;
                if (t.hand.length > 0) {
                    let i = Math.floor(io.rng() * t.hand.length);
                    if (!player.isHuman) { let best = 0; t.hand.forEach((c, k) => { if (aiCardValue(c) > aiCardValue(t.hand[best])) best = k; }); i = best; }
                    got = t.hand.splice(i, 1)[0];
                } else {
                    const eq = getAllEquipCards(t).filter(e => e.card.name !== '翠竹剑');
                    if (eq.length > 0) {
                        let e = eq[Math.floor(io.rng() * eq.length)];
                        if (!player.isHuman) e = eq.reduce((a, b) => aiCardValue(b.card) > aiCardValue(a.card) ? b : a);
                        removeEquip(t, e.slot); got = e.card;
                    }
                }
                if (got) { player.hand.push(got); log(`犷勇：${player.name} 获得 ${t.name} 的一张牌（${got.name}）`); }
                else log(`犷勇：${t.name} 没有可以获得的牌`);
                if (player.hp < player.maxHp && player.maxHp > 1) {
                    player.maxHp = Math.max(1, player.maxHp - 1);
                    if (player.hp > player.maxHp) player.hp = player.maxHp;
                    log(`犷勇：${player.name} 不是满血，体力上限-1（当前 ${hpText(player.hp)}/${player.maxHp}）`);
                }
                refreshUI();
                resolve();
            });
        });
    }

    // 【技能·据陲】连招：使用锦囊牌时，若上一张牌是装备牌则触发
    function juChuiOnCardUsed(player, card, targetIds) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'juChui')) { resolve(); return; }
            if (!card || card.type !== 'trick') { resolve(); return; }
            if (player.lastUsedType !== 'equip') { resolve(); return; }
            log(`据陲：${player.name} 在装备牌之后使用锦囊【${card.name}】，触发连招`);
            const cands = [];
            (Array.isArray(targetIds) ? targetIds : []).forEach(id => {
                const p = players[id];
                if (p && p.isAlive && cands.indexOf(p) === -1) cands.push(p);
            });
            if (cands.indexOf(player) === -1) cands.push(player);   // 也可以选自己
            const pickTarget = () => new Promise(res => {
                if (cands.length === 1) { res(cands[0]); return; }
                if (!player.isHuman) {
                    const en = cands.filter(p => aiIsEnemy(player, p));
                    res(en.length ? en.reduce((a, b) => aiThreatOf(b) > aiThreatOf(a) ? b : a) : cands[0]);
                    return;
                }
                requestHumanChoice('据陲：选择这张锦囊牌的一个目标（或自己）', cands.map(p => ({ label: p.name + (p.id === player.id ? '（自己）' : ''), value: p }))).then(v => res(v || cands[0]));
            });
            pickTarget().then(t => {
                if (t.maxHp <= player.maxHp) {
                    // 其体力上限不大于你 → 令其失去或回复 1 点体力
                    const chooseAct = () => new Promise(res => {
                        if (!player.isHuman) { res(aiIsFriend(player, t) ? 'heal' : 'lose'); return; }
                        requestHumanChoice(`据陲：${t.name} 的体力上限(${t.maxHp}) 不大于你(${player.maxHp})，选择`, [{ label: '令其失去 1 点体力', value: 'lose' }, { label: '令其回复 1 点体力', value: 'heal' }]).then(v => res(v || 'lose'));
                    });
                    chooseAct().then(act => {
                        if (act === 'heal') {
                            t.hp = Math.min(t.maxHp, t.hp + 1);
                            log(`据陲：${t.name} 回复 1 点体力（当前 ${hpText(t.hp)}/${hpText(t.maxHp)}）`);
                        } else if (!tongTouPreventLoss(t, '失去 1 点体力')) {
                            t.hp -= 1;
                            notifyHpLost(t, 1, { type: 'loss' });
                            log(`据陲：${t.name} 失去 1 点体力（当前 ${hpText(t.hp)}/${hpText(t.maxHp)}）`);
                            if (t.hp <= 0) startDyingCheck(t);
                        }
                        refreshUI(); resolve();
                    });
                } else {
                    // 其体力上限大于你 → 选一种类别：获得牌堆一张，该角色本回合不能使用该类别
                    const chooseType = () => new Promise(res => {
                        const opts = [{ label: '基本牌', value: 'basic' }, { label: '锦囊牌', value: 'trick' }, { label: '装备牌', value: 'equip' }];
                        if (!player.isHuman) { res('basic'); return; }
                        requestHumanChoice(`据陲：${t.name} 的体力上限(${t.maxHp}) 大于你(${player.maxHp})，选择一种牌的类别`, opts).then(v => res(v || 'basic'));
                    });
                    chooseType().then(type => {
                        const idx = deckPile.findIndex(c => c.type === type);
                        if (idx !== -1) {
                            const c = deckPile.splice(idx, 1)[0];
                            updateDeckCount();
                            player.hand.push(c);
                            log(`据陲：${player.name} 从牌堆获得【${c.name}】`);
                        } else {
                            log(`据陲：牌堆里已经没有${typeName(type)}了`);
                        }
                        if (!t.forbidTypes) t.forbidTypes = [];
                        if (t.forbidTypes.indexOf(type) === -1) t.forbidTypes.push(type);
                        log(`据陲：${t.name} 本回合不能使用${typeName(type)}`);
                        refreshUI(); resolve();
                    });
                }
            });
        });
    }

    // ======================= 409 =======================
    // 【技能·望色】唯一目标指向时：议事（各展示一张牌比颜色）
    function doWangSe(self, other) {
        if (!self || !other || !self.hand.length || !other.hand.length) {
            log('望色：有一方没有手牌，无法议事');
            return Promise.resolve();
        }
        const pickOne = (p, who) => p.isHuman
            ? requestHumanShow(p, `望色·议事（${who}）：展示一张手牌`)
            : Promise.resolve(p.hand[Math.floor(io.rng() * p.hand.length)]);
        return pickOne(self, self.name).then(c1 => {
            if (!c1) return Promise.resolve();
            return pickOne(other, other.name).then(c2 => {
                if (!c2) return Promise.resolve();
                const col = (c) => (c.color === 'red' || c.suit === '♥' || c.suit === '♦') ? 'red' : 'black';
                const cn = (x) => x === 'red' ? '红色' : '黑色';
                log(`望色·议事：${self.name} 展示 ${c1.suit}${c1.point}${c1.name}（${cn(col(c1))}），${other.name} 展示 ${c2.suit}${c2.point}${c2.name}（${cn(col(c2))}）`);
                if (col(c1) === col(c2)) {
                    // 颜色相同：若已经处于"可转移伤害"状态，则改为弃置对方一张手牌
                    if (self.wangSeTransferId !== null && self.wangSeTransferId !== undefined) {
                        if (other.hand.length > 0) {
                            const oi = Math.floor(io.rng() * other.hand.length);
                            const gone = other.hand.splice(oi, 1)[0];
                            discardPile.push(gone);
                            recordDiscard(other, gone);
                            onMagneticCardLeaveHand(other, gone);
                            onCardLeaveHand(other, gone);
                            log(`望色：颜色相同，但你已可转移伤害 → 改为弃置 ${other.name} 的一张手牌（${gone.name}）`);
                        } else {
                            log(`望色：颜色相同，但你已可转移伤害，且 ${other.name} 没有手牌可弃`);
                        }
                    } else {
                        self.wangSeTransferId = other.id;
                        log(`望色：颜色相同！${self.name} 可将下一次受到的伤害转移给 ${other.name}`);
                    }
                } else {
                    other.maxHp = Math.max(1, other.maxHp - 1);
                    if (other.hp > other.maxHp) other.hp = other.maxHp;
                    self.wangSeDisabled = true;
                    log(`望色：颜色不同，${other.name} 体力上限-1（${hpText(other.hp)}/${other.maxHp}），${self.name} 本回合【望色】失效`);
                    junTuCheck(self);
                }
                refreshUI();
            });
        });
    }

    // 望色的触发判定（返回是否触发了议事）
    function wangSeOnCardUsed(player, usedCard, targetIds) {
        const ids = Array.isArray(targetIds) ? targetIds : [];
        if (ids.length !== 1) return Promise.resolve();
        const onlyId = ids[0];
        // ① 自己用牌，唯一目标是别人
        if (hasSkill(player, 'wangSe') && !player.wangSeDisabled && onlyId !== player.id) {
            const other = players[onlyId];
            if (other && other.isAlive) return doWangSe(player, other);
            return Promise.resolve();
        }
        // ② 别人用牌，唯一目标是自己（自己是 409）
        const me = players.find(p => p && p.isAlive && hasSkill(p, 'wangSe') && !p.wangSeDisabled
            && p.id !== player.id && onlyId === p.id);
        if (me) return doWangSe(me, player);
        return Promise.resolve();
    }

    // 【技能·權空】锁定技：使用/打出牌结算结束时，若类别与上一张不同 →
    //   查看牌堆顶 3 张，{将此牌插于其中任意位置}，并记录此牌类型一回合；
    //   然后获得"与其不相邻"的牌。{花括号被【君途】删除时不置入，改为直接摸 3 张}
    //   三种类别都被记录时，本回合技能失效。回合外打出【闪】同样触发。
    //   另外：获得的牌的牌名若本回合获得过，弃置之。
    //   额外：每因为此技能弃置两张牌，摸一张牌（计数器跨回合累加）。
    function quanKongOnPlayed(player, playedCard) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'quanKong')) { resolve(); return; }
            if (player.quanKongDisabled) { resolve(); return; }
            const type = playedCard && playedCard.type;
            if (!type) { resolve(); return; }
            if (player.lastUsedType === type) { resolve(); return; }   // 类别与上一张相同，不触发

            // ① 记录本张牌的类别
            if (!player.quanKongTypes) player.quanKongTypes = [];
            if (player.quanKongTypes.indexOf(type) === -1) player.quanKongTypes.push(type);
            log(`權空：${player.name} 的【${playedCard.name}】类别【${typeName(type)}】与上一张不同（已记录 ${player.quanKongTypes.map(typeName).join('、')}）`);

            // ② 结算"因此获得的牌"：牌名本回合获得过 → 弃置
            const settleGain = (cards) => {
                if (!player.gainedNames) player.gainedNames = [];
                (cards || []).forEach(c => {
                    if (player.gainedNames.indexOf(c.name) !== -1) {
                        discardPile.push(c);
                        log(`權空：${c.suit}${c.point}${c.name} 的牌名本回合已获得过，弃置`);
                        // 额外效果：每因为此技能弃置两张牌 → 从牌堆底摸一张
                        quanKongDiscardBonus(player);
                    } else {
                        player.hand.push(c);
                        log(`權空：获得 ${c.suit}${c.point}${c.name}`);
                    }
                });
                if (player.quanKongTypes.length >= 3) {
                    player.quanKongDisabled = true;
                    log(`權空：三种类别都已记录，${player.name} 本回合【權空】失效`);
                    junTuCheck(player);
                }
                refreshUI();
                resolve();
            };

            // ③ 花括号（{将此牌插于其中任意位置}）被君途删除 → 不置入，直接摸 3
            const drawThree = (why) => {
                log(`權空：${why}，直接摸 3 张`);
                const drawn = [];
                for (let i = 0; i < 3; i++) { const c = drawCard(); if (c) drawn.push(c); }
                settleGain(drawn);
            };
            if (player.junTuSubOff) { drawThree('花括号已被君途删除，不插入牌堆顶'); return; }

            // 取回这张牌：优先从弃牌堆；若它还在装备区（装备牌），则直接离开装备区强行插入
            const di = discardPile.indexOf(playedCard);
            if (di !== -1) {
                discardPile.splice(di, 1);
            } else {
                let taken = null;
                for (let s = 0; s < EQUIP_SLOTS.length; s++) {
                    const slot = EQUIP_SLOTS[s];
                    if (player.equipment[slot] === playedCard) { taken = removeEquip(player, slot); break; }
                }
                if (!taken) { drawThree('此牌既不在弃牌堆也不在装备区，无法插入'); return; }
                log(`權空：${playedCard.name} 离开装备区，强行插入牌堆顶`);
                refreshUI();
            }

            const top = [];
            for (let i = 0; i < 3; i++) { const c = drawCard(); if (!c) break; top.push(c); }
            const options = [];
            for (let i = 1; i <= top.length + 1; i++) {
                let label;
                if (i === 1) label = '1 · 最上方';
                else if (i === top.length + 1) label = `${i} · 最下方`;
                else label = `${i} · 第${i - 1}张与第${i}张之间`;
                options.push({ label: label, value: i });
            }
            const askPos = () => new Promise(res => {
                if (!player.isHuman) { res(1); return; }
                requestHumanChoice(`權空：把【${playedCard.name}】插入牌堆顶 ${top.length} 张的哪个位置？`, options).then(v => res(v || 1));
            });
            askPos().then(pos => {
                const arranged = top.slice();
                const insertAt = Math.max(0, Math.min(arranged.length, pos - 1));
                arranged.splice(insertAt, 0, playedCard);
                // "与其不相邻"的牌：既不是插入的那张，也不在它左右两侧
                const gainIdx = [];
                arranged.forEach((c, idx) => {
                    if (idx === insertAt || idx === insertAt - 1 || idx === insertAt + 1) return;
                    gainIdx.push(idx);
                });
                const remain = arranged.filter((c, idx) => gainIdx.indexOf(idx) === -1);
                for (let i = remain.length - 1; i >= 0; i--) deckPile.push(remain[i]);   // 还原后的顺序放回牌堆顶
                updateDeckCount();
                const gainCards = gainIdx.map(i => arranged[i]);
                log(`權空：插入第 ${pos} 位，获得不相邻的 ${gainCards.length} 张`);
                settleGain(gainCards);
            });
        });
    }
    // 兼容旧名（别处仍可能调用）
    function quanKongOnCardUsed(player, card) { return quanKongOnPlayed(player, card); }

    // 【技能·君途】望色 + 權空 都失效后，可预约下回合准备阶段删除"花括号内效果"一回合
    //  花括号内容 = 【子衿】{对未献图角色无距离/次数限制} + 【權空】{曾是你手牌的牌弃置}
    function junTuCheck(player) {
        if (!player || !hasSkill(player, 'junTu')) return;
        if (!player.wangSeDisabled || !player.quanKongDisabled) return;
        if (player.junTuAsked) return;
        player.junTuAsked = true;
        const ask = () => new Promise(res => {
            if (!player.isHuman) { res(true); return; }
            requestHumanChoice('君途：【望色】【權空】都已失效，是否发动？（立即：本回合手牌上限+2；下个回合准备阶段：一回合删除花括号内效果）', [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
        });
        ask().then(yes => {
            if (yes) {
                player.junTuPending = true;     // 下个回合准备阶段：删除花括号效果一回合
                player.junTuBonus = true;       // 立即生效：本回合手牌上限 +2
                log('君途：发动！本回合手牌上限立即 +2；下个回合准备阶段删除花括号效果一回合');
                refreshUI();
            }
        });
    }

    // 【技能·子衿】准备阶段：其他角色可以对你发动"献图"
    function ziJinPrepare(player) {
        return new Promise((resolve) => {
            if (!player || !player.isAlive || !hasSkill(player, 'ziJin')) { resolve(); return; }
            const others = players.filter(p => p.isAlive && p.id !== player.id);
            if (others.length === 0) { resolve(); return; }
            player.ziJinMark = null;
            const doXianTu = () => {
            log(`子衿：${player.name} 的准备阶段，其他角色可以对${player.name}发动「献图」`);
            let i = 0;
            const next = () => {
                if (i >= others.length) { refreshUI(); resolve(); return; }
                const p = others[i++];
                const decide = () => new Promise(res => {
                    // 注意：献图是"先摸两张，再给出两张"，所以手牌很少也能发动（不再预先要求 2 张）
                    if (!p.isHuman) { res(true); return; }   // AI：无论敌我，100% 献图（409 子衿）
                    requestHumanChoice(`子衿：是否对 ${player.name} 发动「献图」？（摸两张，然后给其两张）`, [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
                });
                decide().then(yes => {
                    if (!yes) {
                        log(`子衿：${p.name} 没有发动献图`);
                        gameSetTimeout(next, 200);
                        return;
                    }
                    for (let k = 0; k < 2; k++) { const c = drawCard(); if (c) p.hand.push(c); }
                    const giveCount = Math.min(2, p.hand.length);
                    const finishGive = (cards) => {
                        (cards || []).forEach(c => { const idx = p.hand.indexOf(c); if (idx !== -1) { p.hand.splice(idx, 1); player.hand.push(c); } });
                        if (player.xianTuPlayers.indexOf(p.id) === -1) player.xianTuPlayers.push(p.id);
                        log(`子衿：${p.name} 对 ${player.name} 发动献图，摸两张并给出 ${(cards || []).length} 张`);
                        refreshUI();
                        gameSetTimeout(next, 300);
                    };
                    if (giveCount === 0) { finishGive([]); return; }
                    if (p.isHuman) {
                        requestHumanMultiSelect(p, p.hand.slice(), giveCount, `献图：选择给 ${player.name} 的 ${giveCount} 张牌`).then(sel => {
                            finishGive(sel && sel.length ? sel : p.hand.slice(0, giveCount));
                        });
                    } else {
                        // AI 献图倾向于给【杀】、【闪】、【无懈可击】，同类里先给价值低的
                        const _giveRank = (c) => SHA_NAMES.includes(c.name) ? 0 : (c.name === '闪' ? 1 : (c.name === '无懈可击' ? 2 : 3));
                        finishGive(p.hand.slice().sort((a, b) => (_giveRank(a) - _giveRank(b)) || (aiCardValue(a) - aiCardValue(b))).slice(0, giveCount));
                    }
                });
            };
            next();
            };

            // 花括号：发动献图前先选一名角色立约——若其不发动献图，你对其使用牌无次数/距离限制
            const pickMark = () => new Promise(res => {
                if (!player.isHuman) {
                    const en = others.filter(p => aiIsEnemy(player, p));
                    res((en.length ? en : others).reduce((a, b) => aiThreatOf(b) > aiThreatOf(a) ? b : a));
                    return;
                }
                requestHumanChoice('子衿：选择一名角色立约——若其不发动献图，你对其使用牌无次数/距离限制', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || others[0]));
            });
            pickMark().then(markTarget => {
                const markId = markTarget ? markTarget.id : null;
                // 记录立约对象；献图全部结束后再判断其是否发动
                const done = resolve;
                resolve = (v) => {
                    if (markId !== null && player.xianTuPlayers.indexOf(markId) === -1) {
                        player.ziJinMark = markId;
                        const t = players[markId];
                        log(`子衿：${t ? t.name : markId} 没有发动献图，${player.name} 对其使用牌无次数/距离限制`);
                    }
                    refreshUI();
                    done(v);
                };
                doXianTu();
            });
        });
    }

    // 409 的准备阶段统一处理：君途生效 → 子衿献图
    function p409Prepare(player) {
        if (player.junTuPending) {
            player.junTuPending = false;
            player.junTuSubOff = true;
            log(`君途：${player.name} 本回合删除花括号内效果（【子衿】立约限制、【權空】插入牌堆顶均不生效，權空改为直接摸3）`);
        }
        return ziJinPrepare(player);
    }

    // 【子衿】花括号：对"立约对象且其没有献图"的角色用牌无距离/次数限制（君途删除时失效）
    function ziJinIgnoreLimit(self, target) {
        if (!self || !target) return false;
        if (!hasSkill(self, 'ziJin')) return false;
        if (self.junTuSubOff) return false;
        if (self.ziJinMark === null || self.ziJinMark === undefined) return false;
        return target.id === self.ziJinMark;
    }

    // ======================= 程浩志 =======================
    // 翻面：正面/背面切换；背面朝上的角色下个回合被跳过并翻回正面
    function flipPlayer(p, reason) {
        if (!p) return;
        p.flipped = !p.flipped;
        p.flipCount = (p.flipCount || 0) + 1;
        log(`${p.name} 翻面 → ${p.flipped ? '背面朝上（下个回合跳过）' : '正面朝上'}${reason ? `（${reason}）` : ''}，累计翻面 ${p.flipCount} 次`);
        refreshUI();
    }

    // 计算下一个回合的玩家：背面朝上者跳过本回合并翻回正面
    function nextTurnPlayer(fromIndex) {
        const n = players.length;
        let idx = fromIndex;
        for (let steps = 0; steps < n * 2; steps++) {
            idx = (idx + 1) % n;
            const p = players[idx];
            if (!p || !p.isAlive) continue;
            if (p.cancelNext && p.cancelNext.indexOf('turn') !== -1) {
                p.cancelNext.splice(p.cancelNext.indexOf('turn'), 1);
                log(`明洪：${p.name} 的回合被取消`);
                refreshUI();
                continue;
            }
            if (p.flipped || p.skipTurnOnce) {
                if (p.skipTurnOnce) { p.skipTurnOnce = false; log(`${p.name} 的回合被跳过`); }
                if (p.flipped) {
                    p.flipped = false;
                    p.flipCount = (p.flipCount || 0) + 1;
                    log(`${p.name} 背面朝上，跳过本回合并翻回正面（累计翻面 ${p.flipCount} 次）`);
                }
                refreshUI();
                continue;
            }
            return idx;
        }
        return idx;
    }

    // 【技能·狂化】距离为 1 的角色结束阶段：视为对其使用一张【决斗】
    function kuangHuaOnTurnEnd(endingPlayer) {
        return new Promise((resolve) => {
            if (!endingPlayer || !endingPlayer.isAlive) { resolve(); return; }
            const owner = players.find(p => p && p.isAlive && hasSkill(p, 'kuangHua') && p.id !== endingPlayer.id);
            if (!owner) { resolve(); return; }
            if (getDistance(owner, endingPlayer) !== 1) { resolve(); return; }
            log(`狂化：${owner.name} 视为对 ${endingPlayer.name} 使用【决斗】（距离为 1）`);
            resolveDuel(owner, endingPlayer).then(() => resolve());
        });
    }

    // 【技能·狂化】决斗造成伤害：摸 X 张（X=受伤者已损失体力）并翻面
    function kuangHuaOnDuelDamage(user, victim) {
        if (!user || !user.isAlive || !hasSkill(user, 'kuangHua')) return;
        const lost = Math.max(0, (victim.maxHp || 0) - (victim.hp || 0));
        if (lost > 0) {
            for (let i = 0; i < lost; i++) { const c = drawCard(); if (c) user.hand.push(c); }
            log(`狂化：${user.name} 的决斗造成伤害，${victim.name} 已损失 ${lost} 点体力 → 摸 ${lost} 张牌`);
        }
        flipPlayer(user, '狂化·决斗造成伤害');
    }

    // 【技能·狂化】受到伤害：从牌堆获得一张【杀】
    function kuangHuaOnDamaged(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'kuangHua')) return;
        const i = deckPile.findIndex(c => c.name === '杀');
        if (i === -1) { log('狂化：牌堆里没有【杀】'); return; }
        const card = deckPile.splice(i, 1)[0];
        updateDeckCount();
        p.hand.push(card);
        log(`狂化：${p.name} 受到伤害，从牌堆获得一张【杀】`);
        refreshUI();
    }

    // 【技能·鼠掘】出牌阶段指定目标
    function shuJueOnCardUsed(player, isSelfTarget, targetIds) {
        if (!player || !player.isAlive || !hasSkill(player, 'shuJue')) return;
        if (currentPhase !== '出牌阶段') return;
        const others = (Array.isArray(targetIds) ? targetIds : []).filter(id => id !== player.id);
        if (isSelfTarget) {
            player.maxHp += 1;
            const c = drawCard(); if (c) player.hand.push(c);
            log(`鼠掘：${player.name} 以自己为目标 → 体力上限+1（${player.maxHp}）并摸一张牌`);
        }
        if (others.length > 0) {
            if (player.maxHp > 1) {
                player.maxHp -= 1;
                if (player.hp > player.maxHp) player.hp = player.maxHp;
            }
            if (player.hand.length > 0) {
                let ri = Math.floor(io.rng() * player.hand.length);
                if (!player.isHuman) { let lo = 0; player.hand.forEach((c, k) => { if (aiCardValue(c) < aiCardValue(player.hand[lo])) lo = k; }); ri = lo; }
                const gone = player.hand.splice(ri, 1)[0];
                discardPile.push(gone); recordDiscard(player, gone);
                onMagneticCardLeaveHand(player, gone); onCardLeaveHand(player, gone);
                log(`鼠掘：${player.name} 以其他角色为目标 → 体力上限-1（${player.maxHp}）并弃一张牌（${gone.name}）`);
            } else {
                log(`鼠掘：${player.name} 以其他角色为目标 → 体力上限-1（${player.maxHp}），但没有牌可弃`);
            }
        }
        refreshUI();
    }

    // 【技能·鼠掘】出牌阶段结束：未满血则摸已损失体力张牌、上限调整为体力值、跳过弃牌阶段并翻面
    function shuJueOnPlayEnd(player) {
        if (!player || !player.isAlive || !hasSkill(player, 'shuJue')) return false;
        if (player.hp >= player.maxHp) return false;
        const lost = Math.max(0, player.maxHp - player.hp);
        for (let i = 0; i < lost; i++) { const c = drawCard(); if (c) player.hand.push(c); }
        player.maxHp = Math.max(1, player.hp);
        log(`鼠掘：${player.name} 出牌阶段结束且未满血 → 摸 ${lost} 张牌，体力上限调整为 ${player.maxHp}，跳过弃牌阶段并翻面`);
        flipPlayer(player, '鼠掘·出牌阶段结束');
        refreshUI();
        return true;
    }

    // 【技能·献身】限定技：其他角色的准备阶段，翻面次数≥3 时发动
    //   令一名角色不断对你使用决斗直到一方死亡，然后另一方翻面
    function xianShenTry(currentPlayer) {
        return new Promise((resolve) => {
            const curId = currentPlayer ? currentPlayer.id : -1;
            const self = players.find(p => p && p.isAlive && hasSkill(p, 'xianShen') && p.id !== curId);
            if (!self) { resolve(); return; }
            if (self.usedXianShen) { resolve(); return; }
            if ((self.flipCount || 0) < 3) { resolve(); return; }
            const others = players.filter(p => p.isAlive && p.id !== self.id);
            if (others.length === 0) { resolve(); return; }
            const decide = () => new Promise(res => {
                if (!self.isHuman) { res(false); return; }   // AI 不主动发动
                const who = currentPlayer ? `${currentPlayer.name}的准备阶段` : '准备阶段';
                requestHumanChoice(`献身（限定技）：${who}，是否发动？（已翻面 ${self.flipCount} 次；与一名角色死斗到一方死亡，存活方翻面）`, [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
            });
            decide().then(yes => {
                if (!yes) { resolve(); return; }
                const pick = () => new Promise(res => {
                    if (!self.isHuman) { res(others[0]); return; }
                    requestHumanChoice('献身：选择一名角色，令其不断对你使用决斗直到一方死亡', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
                });
                pick().then(target => {
                    if (!target) { resolve(); return; }
                    self.usedXianShen = true;
                    log(`献身：${self.name} 与 ${target.name} 开始死斗！`);
                    const loop = () => {
                        if (!self.isAlive || !target.isAlive || self.hp <= 0 || target.hp <= 0) {
                            const survivor = (self.isAlive && self.hp > 0) ? self : ((target.isAlive && target.hp > 0) ? target : null);
                            if (survivor) { log(`献身：死斗结束，${survivor.name} 存活`); flipPlayer(survivor, '献身·死斗结束'); }
                            refreshUI();
                            resolve();
                            return;
                        }
                        resolveDuel(target, self).then(() => gameSetTimeout(loop, 750));
                    };
                    loop();
                });
            });
        });
    }

    // ======================= zzk =======================
    // 【技能·判行】三转换技：阳 / 阴 / 乾
    const PAN_XING_STATES = ['阳', '阴', '乾'];
    function panXingNextState(p) {
        const i = PAN_XING_STATES.indexOf(p.panXingState || '阳');
        p.panXingState = PAN_XING_STATES[(i + 1) % PAN_XING_STATES.length];
    }

    // 拆对方一张牌（手牌优先，其次装备）
    function panXingDismantle(owner, target) {
        return new Promise((resolve) => {
            let card = null;
            if (target.hand.length > 0) {
                let i = Math.floor(io.rng() * target.hand.length);
                if (!owner.isHuman) { let hi = 0; target.hand.forEach((c, k) => { if (aiCardValue(c) > aiCardValue(target.hand[hi])) hi = k; }); i = hi; }
                card = target.hand.splice(i, 1)[0];
                discardPile.push(card); recordDiscard(target, card); onCardLeaveHand(target, card);
            } else {
                const eq = getAllEquipCards(target).filter(e => e.card.name !== '翠竹剑');
                if (eq.length > 0) {
                    let e = eq[Math.floor(io.rng() * eq.length)];
                    if (!owner.isHuman) e = eq.reduce((a, b) => aiCardValue(b.card) > aiCardValue(a.card) ? b : a);
                    removeEquip(target, e.slot); card = e.card; discardPile.push(card);
                }
            }
            if (card) log(`判行：${owner.name} 拆掉 ${target.name} 的一张牌（${card.name}）`);
            else log(`判行：${target.name} 没有牌可拆`);
            refreshUI();
            resolve();
        });
    }

    // 判行：因挑衅受到伤害后的奖励（按当前转换状态）
    function panXingReward(owner) {
        const st = owner.panXingState || '阳';
        // 明洪的 X 用"因判行受伤后、奖励结算前"的已损失体力，避免阳先回血导致 X=0
        const lostForMingHong = Math.max(0, (owner.maxHp || 0) - (owner.hp || 0));
        log(`判行：${owner.name} 因挑衅受到伤害，触发【${st}】（已损失体力 ${lostForMingHong}）`);
        if (st === '阳') {
            owner.hp = Math.min(owner.maxHp, owner.hp + 1);
            log(`判行·阳：${owner.name} 回复 1 点体力（${hpText(owner.hp)}/${hpText(owner.maxHp)}）`);
            mingHongOffer(owner, 'heal', lostForMingHong);
        } else if (st === '阴') {
            for (let i = 0; i < 2; i++) { const c = drawCard(); if (c) owner.hand.push(c); }
            log(`判行·阴：${owner.name} 摸两张牌`);
            mingHongOffer(owner, 'draw', lostForMingHong);
        } else {
            log(`判行·乾：${owner.name} 将获得一个额外回合`);
            mingHongOffer(owner, 'turn', lostForMingHong);
            pendingExtraTurnPlayer = owner.id;
        }
        panXingNextState(owner);
        refreshUI();
    }

    // 判行：每回合结束阶段，挑衅当前回合角色（可以挑衅自己）
    function panXingOnTurnEnd(currentTurnPlayer) {
        return new Promise((resolve) => {
            if (!currentTurnPlayer || !currentTurnPlayer.isAlive) { resolve(); return; }
            const owner = players.find(p => p && p.isAlive && hasSkill(p, 'panXing'));
            if (!owner) { resolve(); return; }
            const target = currentTurnPlayer;
            const decide = () => new Promise(res => {
                if (!owner.isHuman) { res(true); return; }   // zzk AI：必定挑衅
                requestHumanChoice(`判行：是否挑衅 ${target.name}${target.id === owner.id ? '（自己）' : ''}？（对方可对你出【杀】，或被你拆一张牌）`, [{ label: '挑衅', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
            });
            decide().then(yes => {
                if (!yes) { resolve(); return; }
                log(`判行：${owner.name} 挑衅 ${target.name}${target.id === owner.id ? '（自己）' : ''}`);
                // 判行每次发动：摸一张牌
                { const c = drawCard(); if (c) owner.hand.push(c); log(`判行：${owner.name} 摸一张牌`); refreshUI(); }
                const chooseAction = () => new Promise(res => {
                    if (!target.isHuman) {
                        if (target.id === owner.id) { res('card'); return; }   // 挑衅自己时 AI 不出【杀】
                        const hasSha = target.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(target, c));
                        res(hasSha && (owner.hp <= 2 || target.hp >= owner.hp) ? 'sha' : 'card');
                        return;
                    }
                    requestHumanChoice(`判行：${target.name} 选择——对 ${owner.name} 出一张【杀】，或让 ${owner.name} 拆你一张牌`, [{ label: '出一张【杀】', value: 'sha' }, { label: '被拆一张牌', value: 'card' }]).then(v => res(v || 'card'));
                });
                chooseAction().then(act => {
                    const shaOpts = target.hand.filter(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(target, c));
                    if (act !== 'sha' || shaOpts.length === 0) {
                        if (act === 'sha') log(`判行：${target.name} 没有【杀】，改为被拆一张牌`);
                        panXingDismantle(owner, target).then(() => resolve());
                        return;
                    }
                    const pickSha = () => new Promise(res => {
                        if (!target.isHuman) { res(shaOpts[0]); return; }
                        requestHumanChoice(`判行：选择一张【杀】对 ${owner.name} 使用`, shaOpts.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || shaOpts[0]));
                    });
                    pickSha().then(sha => {
                        const idx = target.hand.indexOf(sha);
                        if (idx !== -1) { target.hand.splice(idx, 1); discardPile.push(sha); recordDiscard(target, sha); onCardLeaveHand(target, sha); }
                        log(`判行：${target.name} 对 ${owner.name} 使用【${sha.name}】`);
                        const beforeCount = (owner.damageTakenCount || 0);
                        resolveSha(target, owner, sha, false, sha.name === '火杀').then(() => {
                            // 伤害是"特效播完后"才结算的，这里等一会儿再判定
                            setTimeout(() => {
                                if ((owner.damageTakenCount || 0) > beforeCount) panXingReward(owner);
                                resolve();
                            }, DAMAGE_FX_MS + 150);
                        });
                    });
                });
            });
        });
    }

    // 【技能·明洪】因判行受到伤害/摸牌/进行回合后：令最多 X（=已损失体力+1）人下一次对应行动被取消
    function mingHongOffer(owner, kind, xOverride) {
        return new Promise((resolve) => {
            if (!owner || !owner.isAlive || !hasSkill(owner, 'mingHong')) { resolve(); return; }
            const lost = (xOverride !== undefined && xOverride !== null) ? xOverride : ((owner.maxHp || 0) - (owner.hp || 0));
            const X = Math.max(0, lost + 1);   // X = 已损失体力 + 1
            if (X <= 0) { log('明洪：无法取消他人的行动'); resolve(); return; }
            const others = players.filter(p => p.isAlive && p.id !== owner.id && !(p.cancelNext && p.cancelNext.indexOf(kind) !== -1));
            if (others.length === 0) { log('明洪：没有可指定的角色'); resolve(); return; }
            const kindName = kind === 'heal' ? '回复体力' : kind === 'draw' ? '摸牌' : '进行回合';
            const chosen = [];
            const apply = () => {
                chosen.forEach(p => {
                    if (!p.cancelNext) p.cancelNext = [];
                    if (p.cancelNext.indexOf(kind) === -1) p.cancelNext.push(kind);
                    log(`明洪：${p.name} 下一次${kindName}将被取消`);
                });
                refreshUI(); resolve();
            };
            const askNext = (i) => {
                if (i >= others.length || chosen.length >= X) { apply(); return; }
                const p = others[i];
                if (!owner.isHuman) {
                    if (aiIsEnemy(owner, p)) chosen.push(p);
                    askNext(i + 1);
                    return;
                }
                requestHumanChoice(`明洪：是否令 ${p.name} 下一次${kindName}被取消？（最多 ${X} 人，已选 ${chosen.length}）`, [{ label: '是', value: true }, { label: '否', value: false }, { label: '结束选择', value: 'stop' }]).then(v => {
                    if (v === 'stop') { apply(); return; }
                    if (v) chosen.push(p);
                    askNext(i + 1);
                });
            };
            askNext(0);
        });
    }

    // 明洪：取消判定（返回 true 表示被取消）
    function mingHongCancel(p, kind) {
        if (!p || !p.cancelNext || p.cancelNext.indexOf(kind) === -1) return false;
        p.cancelNext.splice(p.cancelNext.indexOf(kind), 1);
        log(`明洪：${p.name} 的${kind === 'heal' ? '回复体力' : kind === 'draw' ? '摸牌' : '回合'}被取消`);
        refreshUI();
        return true;
    }

    // 【技能·搏烈】蓄力技 2/2
    function boLieCharge(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'boLie')) return;
        if (p.damagedThisTurn) { log(`搏烈：${p.name} 本回合受到过伤害，不蓄力`); return; }
        if ((p.lieCharge || 0) >= 2) return;
        p.lieCharge = Math.min(2, (p.lieCharge || 0) + 1);
        log(`搏烈：${p.name} 本回合未受伤，蓄力点 +1（${p.lieCharge}/2）`);
        refreshUI();
    }

    // zzk·搏烈：AI 封技能优先级与"无效牌不封技能"武将名单
    const BO_LIE_SKILL_PRIORITY = ['jiQiao', 'ziJin', 'xingHun', 'huanWu', 'fu', 'feiHua', 'fengQi', 'guangYong', 'jiJiao', 'fengTian', 'duoWei', 'chuiFeng', 'geDing', 'zuiMeng', 'yiJi', 'huiShi', 'zhengBai', 'fanTian', 'yaoWu'];
    const BO_LIE_NO_SEAL_GENERALS = ['鸾凤', '武诸葛', '程浩志', '妖沈烬', '异沈烬'];
    function boLieIsNoSealGeneral(p) { return !!p && BO_LIE_NO_SEAL_GENERALS.indexOf(p.general) !== -1; }
    function boLieSealableSkills(t) {
        return (generalDef(t.general).skills || []).filter(id => {
            const tags = (SKILLS[id] && SKILLS[id].tags) || [];
            return tags.indexOf('锁定技') === -1 && tags.indexOf('持恒技') === -1;
        });
    }
    function boLieAiSealCandidates(self) {
        return players.filter(p => p && p.isAlive && p.id !== self.id && aiIsEnemy(self, p)
            && !boLieIsNoSealGeneral(p) && boLieSealableSkills(p).length > 0);
    }

    // 消耗 1 点：其他角色使用牌时询问 → 消耗1点、摸一张牌、令该牌无效
    // （由 askWuxie / askResponse 在结算前调用，不是出牌阶段主动技）
    function boLieTryNegateCard(cardName, actor) {
        return new Promise((resolve) => {
            const owner = players.find(p => p && p.isAlive && hasSkill(p, 'boLie'));
            if (!owner) { resolve(false); return; }
            if (actor && actor.id === owner.id) { resolve(false); return; }   // 自己用的牌不拦
            if ((owner.lieCharge || 0) < 1) { resolve(false); return; }
            if (lieNegateDeclined === cardName) { resolve(false); return; }    // 同一张牌不重复问
            if (!owner.isHuman) {
                // zzk AI：大多数情况攒着 2 点封技能，不浪费在无效牌上；
                // 面对神庞统/武诸葛/程浩志/妖沈烬/异沈烬时用无效牌、不封技能
                const _isEnemy = !!actor && aiIsEnemy(owner, actor);
                if (!_isEnemy) { resolve(false); return; }
                const _special = boLieIsNoSealGeneral(actor);
                if (!_special && (owner.lieCharge || 0) >= 2 && boLieAiSealCandidates(owner).length > 0) {
                    lieNegateDeclined = cardName;
                    resolve(false);
                    return;
                }
                owner.lieCharge = Math.max(0, (owner.lieCharge || 0) - 1);
                const c = drawCard(); if (c) owner.hand.push(c);
                lieNegateDeclined = null;
                log(`搏烈：AI ${owner.name} 消耗 1 点蓄力（剩 ${owner.lieCharge}/2），摸一张牌，令【${cardName}】无效`);
                refreshUI();
                resolve(true);
                return;
            }
            requestHumanChoice(`搏烈：${actor ? actor.name : '其他角色'}使用了【${cardName}】，是否消耗 1 点蓄力（${owner.lieCharge}/2）摸一张牌并令其无效？`, [{ label: '消耗并令其无效', value: true }, { label: '不发动', value: false }]).then(yes => {
                if (!yes) { lieNegateDeclined = cardName; resolve(false); return; }
                owner.lieCharge = Math.max(0, (owner.lieCharge || 0) - 1);
                const c = drawCard(); if (c) owner.hand.push(c);
                lieNegateDeclined = null;
                // 注意：不能设置"下一处伤害无效"——令【闪】无效后，杀本身必须照常造成伤害
                log(`搏烈：${owner.name} 消耗 1 点蓄力（剩 ${owner.lieCharge}/2），摸一张牌，令【${cardName}】无效`);
                refreshUI();
                resolve(true);
            });
        });
    }

    // 消耗 2 点：令一名角色一个技能被封禁（直到其下个回合结束），并对其造成1点伤害（不再失去体力）
    function boLieSpendTwo() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'boLie')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if ((self.lieCharge || 0) < 2) { log('搏烈：蓄力点不足（需要 2）'); return; }
        const others = players.filter(p => p.isAlive && p.id !== self.id);
        if (others.length === 0) { log('搏烈：没有其他角色'); return; }
        if (!self.isHuman && boLieAiSealCandidates(self).length === 0) {
            log(`搏烈：${self.name} 没有值得封技能的敌人（不封神庞统/武诸葛/程浩志/妖沈烬/异沈烬），保留蓄力用于无效牌`);
            return;
        }
        self.lieCharge -= 2;
        log(`搏烈：消耗 2 点蓄力（不再失去体力）`);
        const pickTarget = () => new Promise(res => {
            if (!self.isHuman) { const _cands = boLieAiSealCandidates(self); res(aiBestEnemy(self, p => _cands.indexOf(p) >= 0) || _cands[0]); return; }
            requestHumanChoice('搏烈：选择一名角色（封印其一个技能直到其下个回合结束，并造成1点伤害）', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
        });
        pickTarget().then(t => {
            if (!t) { refreshUI(); return; }
            // 锁定技 / 持恒技 不可封印
            const skillList = (generalDef(t.general).skills || []).filter(id => {
                const tags = (SKILLS[id] && SKILLS[id].tags) || [];
                return tags.indexOf('锁定技') === -1 && tags.indexOf('持恒技') === -1;
            });
            const pickSkill = () => new Promise(res => {
                if (skillList.length === 0) { res(null); return; }
                if (!self.isHuman) {
                    const sorted = skillList.slice().sort((a, b) => {
                        const ia = BO_LIE_SKILL_PRIORITY.indexOf(a), ib = BO_LIE_SKILL_PRIORITY.indexOf(b);
                        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
                    });
                    res(sorted[0]);
                    return;
                }
                requestHumanChoice(`搏烈：选择 ${t.name} 被封禁的技能（直到其下个回合结束）`, skillList.map(id => ({ label: (SKILLS[id] ? SKILLS[id].name : id), value: id }))).then(v => res(v || null));
            });
            pickSkill().then(sid => {
                if (sid) {
                    if (!t.disabledSkills) t.disabledSkills = [];
                    if (t.disabledSkills.indexOf(sid) === -1) t.disabledSkills.push(sid);
                    t.disabledExpireOnOwnTurnEnd = true;
                    log(`搏烈：${t.name} 的技能【${SKILLS[sid] ? SKILLS[sid].name : sid}】被封禁，直到其下个回合结束`);
                } else {
                    log(`搏烈：${t.name} 没有可封印的技能（锁定技/持恒技不可封）`);
                }
                doDamage(t, 1, 'normal', self);
                refreshUI();
            });
        });
    }

    // ======================= 陈中江 =======================
    function hasDuplicatePoint(hand) {
        const seen = new Set();
        for (const c of hand) { if (seen.has(c.point)) return true; seen.add(c.point); }
        return false;
    }

    // 【技能·龙腾】转换技：准备阶段按当前状态结算，然后翻转
    function longTengTrigger(p, why) {
        if (!p || !p.isAlive || !hasSkill(p, 'longTeng')) return;
        // 龙腾（锁定技）：摸牌直到手牌出现相同点数
        let guard = 0;
        while (guard++ < 20 && !hasDuplicatePoint(p.hand)) { const c = drawCard(); if (!c) break; p.hand.push(c); }
        log(`龙腾：${p.name} 摸牌直到手牌出现相同点数（当前 ${p.hand.length} 张）${why ? '（' + why + '）' : ''}`);
        refreshUI();
    }

    // 【技能·清颂】指定唯一目标时：比较体力上限与手牌数
    function qingSongOnCardUsed(player, targetIds) {
        if (!player || !player.isAlive || !hasSkill(player, 'qingSong')) return;
        if (player.qingSongDisabled) return;
        const ids = Array.isArray(targetIds) ? targetIds : [];
        if (ids.length !== 1) return;
        const t = players[ids[0]];
        if (!t || !t.isAlive || t.id === player.id) return;
        const meMax = player.maxHp, meHand = player.hand.length;
        const tMax = t.maxHp, tHand = t.hand.length;
        if (meMax >= tMax || meHand >= tHand) {
            // 四选一（然后对其造成1点伤害）
            const opts = [];
            if (player.hand.length > 0) opts.push({ label: '你弃两张手牌', value: 'discard' });
            if (player.maxHp > 1) opts.push({ label: '你的体力上限-1', value: 'maxhp' });
            opts.push({ label: `${t.name} 增加 1 点体力上限`, value: 'targetMax' });
            opts.push({ label: `${t.name} 摸两张牌`, value: 'targetDraw' });
            const choose = () => new Promise(res => {
                if (opts.length === 0) { res(null); return; }
                if (!player.isHuman) {
                    // 清颂 AI：对方体力上限不大于自己 → 给对面上限；否则给对面摸牌
                    const act0 = (tMax <= meMax) ? 'targetMax' : 'targetDraw';
                    if (gameMode === 'ai') {
                        const labelMap = { discard: '你弃两张手牌', maxhp: '你的体力上限-1', targetMax: `${t.name} 增加 1 点体力上限`, targetDraw: `${t.name} 摸两张牌` };
                        aiDemoBusy = true;
                        aiDemoChoice('清颂：四选一（然后造成1点伤害）', opts.map(o => o.label), [labelMap[act0]]).catch(() => {}).then(() => { aiDemoBusy = false; res(act0); });
                        return;
                    }
                    res(act0);
                    return;
                }
                requestHumanChoice(`清颂：你的上限(${meMax})/手牌(${meHand}) 有一项不小于 ${t.name}(${tMax}/${tHand})，四选一（然后造成1点伤害）`, opts).then(v => res(v || opts[0].value));
            });
            choose().then(act => {
                if (act === 'discard' && player.hand.length > 0) {
                    const n = Math.min(2, player.hand.length);
                    const lost = [];
                    for (let k = 0; k < n; k++) {
                        let i = Math.floor(io.rng() * player.hand.length);
                        if (!player.isHuman) { let lo = 0; player.hand.forEach((c, j) => { if (aiCardValue(c) < aiCardValue(player.hand[lo])) lo = j; }); i = lo; }
                        const gone = player.hand.splice(i, 1)[0];
                        discardPile.push(gone); recordDiscard(player, gone); onCardLeaveHand(player, gone);
                        lost.push(gone.name);
                    }
                    log(`清颂：${player.name} 弃置 ${n} 张手牌（${lost.join('、')}）`);
                } else if (act === 'maxhp') {
                    player.maxHp = Math.max(1, player.maxHp - 1);
                    if (player.hp > player.maxHp) player.hp = player.maxHp;
                    log(`清颂：${player.name} 体力上限-1（${player.maxHp}）`);
                } else if (act === 'targetMax') {
                    if (t.maxHpLock !== null && t.maxHpLock !== undefined) {
                        t.maxHp = t.maxHpLock;
                        log(`清颂：${t.name} 的体力上限被【鹍浴】锁定为 ${t.maxHpLock}，无法增加`);
                    } else {
                        t.maxHp = (t.maxHp || 0) + 1;
                        log(`清颂：${t.name} 的体力上限+1（${t.maxHp}）`);
                    }
                } else if (act === 'targetDraw') {
                    for (let k = 0; k < 2; k++) { const c = drawCard(); if (c) t.hand.push(c); }
                    log(`清颂：${t.name} 摸两张牌`);
                }
                log(`清颂：对 ${t.name} 造成 1 点伤害`);
                doDamage(t, 1, 'normal', player);
                refreshUI();
            });
        } else {
            // 两项都小于对方 → 互换手牌与体力上限
            const myHand = player.hand.slice(), otherHand = t.hand.slice();
            player.hand.length = 0; t.hand.length = 0;
            otherHand.forEach(c => player.hand.push(c));
            myHand.forEach(c => t.hand.push(c));
            const myMax = player.maxHp; player.maxHp = t.maxHp; t.maxHp = myMax;
            // 体力上限被锁定（鹍浴）的角色不参与上限互换
            if (player.maxHpLock !== null && player.maxHpLock !== undefined) player.maxHp = player.maxHpLock;
            if (t.maxHpLock !== null && t.maxHpLock !== undefined) t.maxHp = t.maxHpLock;
            if (player.hp > player.maxHp) player.hp = player.maxHp;
            if (t.hp > t.maxHp) t.hp = t.maxHp;
            player.qingSongDisabled = true;
            log(`清颂：均小于 ${t.name} → 互换手牌与体力上限（${player.name} 上限 ${player.maxHp}，${t.name} 上限 ${t.maxHp}），本技能失效一回合`);
            refreshUI();
        }
    }

    // 【技能·极剿】失效（本回合不能再发动）时回复1点体力
    function jiJiaoAftermath(p) {
        if (!p || !p.isAlive) return;
        if (p.jiJiaoUsedThisTurn) {
            if (p.hp < p.maxHp) {
                p.hp = Math.min(p.maxHp, p.hp + 1);
                log(`极剿：本回合已失效，${p.name} 回复 1 点体力（${hpText(p.hp)}/${hpText(p.maxHp)}）`);
            } else {
                log(`极剿：本回合已失效（体力已满）`);
            }
        }
        mingDangCheck(p);
    }

    // 【技能·明荡】极剿次数为 2k+1 且清颂已失效 → 发动一次龙腾
    function mingDangCheck(p) {
        if (!p || !hasSkill(p, 'mingDang')) return;
        if ((p.jiJiaoTotal || 0) % 2 === 0) return;
        if (!p.qingSongDisabled) return;
        log('明荡：极剿次数为奇数且清颂已失效 → 发动一次龙腾');
        longTengTrigger(p, '明荡');
    }

    // 【技能·极剿】把一张手牌当作无距离/无次数的【杀】使用
    function jiJiao() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'jiJiao')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.jiJiaoUsedThisTurn) { log('极剿本回合已发动过'); return; }
        if (self.hand.length === 0) { log('极剿：没有手牌'); return; }
        const others = players.filter(p => p.isAlive && p.id !== self.id);
        if (others.length === 0) { log('极剿：没有其他角色'); return; }
        const pick = () => new Promise(res => {
            if (!self.isHuman) {
                const pick0 = (self.hand.filter(c => c.name !== '桃').sort((a, b) => aiCardValue(a) - aiCardValue(b))[0] || self.hand[0]);
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoice('极剿：选择一张牌当作【杀】使用（无距离/次数限制）', self.hand.map(c => `${c.suit}${c.point} ${c.name}`), [`${pick0.suit}${pick0.point} ${pick0.name}`]).catch(() => {}).then(() => { aiDemoBusy = false; res(pick0); });
                    return;
                }
                res(pick0);
                return;
            }
            requestHumanChoice('极剿：选择一张牌当作【杀】使用（无距离/次数限制；若手牌还有同点数牌则视为未发动）', self.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || null));
        });
        pick().then(card => {
            if (!card) return;
            const pickT = () => new Promise(res => {
                if (!self.isHuman) {
                    const t0 = aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0];
                    if (gameMode === 'ai') {
                        aiDemoBusy = true;
                        aiDemoChoice('极剿：选择【杀】的目标', others.map(p => p.name), [t0.name]).catch(() => {}).then(() => { aiDemoBusy = false; res(t0); });
                        return;
                    }
                    res(t0);
                    return;
                }
                requestHumanChoice('极剿：选择【杀】的目标', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
            });
            pickT().then(t => {
                if (!t) return;
                self.jiJiaoUsedThisTurn = true;
                self.jiJiaoTotal = (self.jiJiaoTotal || 0) + 1;
                const idx = self.hand.indexOf(card);
                if (idx !== -1) self.hand.splice(idx, 1);
                discardPile.push(card); recordDiscard(self, card); onCardLeaveHand(self, card);
                log(`极剿：${self.name} 将【${card.name}】当作【杀】对 ${t.name} 使用（无距离/次数限制）`);
                card._asSha = true;
                onCardUsed(self, false, card, [t.id]);
                resolveSha(self, t, card, true, false).then(() => {
                    if (self.hand.some(c => c.point === card.point)) {
                        self.jiJiaoUsedThisTurn = false;
                        log('极剿：手牌中还有同点数的牌 → 视为未发动过');
                    }
                    jiJiaoAftermath(self);   // 失效则回复1点体力 + 明荡
                    refreshUI();
                });
            });
        });
    }

    // ======================= sp神关羽 =======================
    // 相连的其他角色：座位上前、后最近的存活角色
    function getLinkedPlayers(p) {
        const n = players.length;
        const out = [];
        [-1, 1].forEach(dir => {
            let idx = (p.id + dir + n) % n;
            for (let step = 0; step < n; step++) {
                const q = players[idx];
                if (q && q.isAlive && q.id !== p.id) { out.push(q); break; }
                idx = (idx + dir + n) % n;
            }
        });
        return out;
    }

    // 【斩月】在【杀】开始结算之前询问（resolveSha 开头 await），保证主目标也能吃到 buff
    function zhanYueTryOnSha(user, target, shaCard) {
        return new Promise((resolve) => {
            try {
                if (!user || !user.isAlive || !hasSkill(user, 'zhanYue')) { resolve(); return; }
                if (!shaCard || shaCard._zhanYueChecked) { resolve(); return; }
                if (!target || !target.isAlive || target.id === user.id) { resolve(); return; }
                shaCard._zhanYueChecked = true;
                const linked = getLinkedPlayers(target).filter(p => p.id !== user.id && p.id !== target.id);
                log(`斩月：${user.name} 的【杀】仅指定 ${target.name} 为目标，可发动（相连角色：${linked.map(p => p.name).join('、') || '无'}）`);
                const ask = () => new Promise(res => {
                    if (!user.isHuman) { res(true); return; }
                    const fromFengTian = !!(shaCard && shaCard._fromFengTian);
                    const linkedText = linked.length > 0 ? `并让至多两名相连角色也成为目标` : `（当前没有相连的其他角色，只能获得无视防具/半血伤害/不计次数的效果）`;
                    requestHumanChoice(`斩月${fromFengTian ? '（封天视为使用【杀】）' : ''}：是否发动？${linkedText}`, [{ label: '发动斩月', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
                });
                ask().then(yes => {
                    if (!yes) { resolve(); return; }
                    const pick = () => new Promise(res => {
                        if (!user.isHuman || linked.length === 0) { res(linked.slice(0, 2)); return; }
                        const chosen = [];
                        const askNext = (i) => {
                            if (i >= linked.length || chosen.length >= 2) { res(chosen); return; }
                            requestHumanChoice(`斩月：是否让 ${linked[i].name} 也成为目标？`, [{ label: '是', value: true }, { label: '否', value: false }, { label: '结束选择', value: 'stop' }]).then(v => {
                                if (v === 'stop') { res(chosen); return; }
                                if (v) chosen.push(linked[i]);
                                askNext(i + 1);
                            });
                        };
                        askNext(0);
                    });
                    pick().then(extraTargets => {
                        // 关键：先把 buff 打到牌上，主目标的结算随后才发生
                        shaCard._zhanYue = true;
                        shaUsedThisTurn = false;   // 不计入次数限制
                        // 伤害统计：从此刻开始收集（主目标 + 额外目标都算）
                        user._zhanYueCollecting = true;
                        zhanYueDamagePool = 0;
                        if (!extraTargets || extraTargets.length === 0) {
                            log(`斩月：${user.name} 发动（无视防具 / 不计次数 / 伤害为目标一半体力），结算后按伤害摸牌`);
                        } else {
                            log(`斩月：${user.name} 令 ${extraTargets.map(p => p.name).join('、')} 也成为目标（无视防具 / 不计次数 / 伤害为一半体力）`);
                            // 额外目标等主目标先结算，再依次结算
                            setTimeout(() => {
                                extraTargets.forEach(t => {
                                    if (!t.isAlive) return;
                                    onTargeted(user, t, shaCard.name, shaCard);
                                    resolveSha(user, t, shaCard, false, shaCard.name === '火杀');
                                });
                            }, 800);
                        }
                        // 此【杀】结算后：摸"造成伤害总数"张牌
                        setTimeout(() => {
                            user._zhanYueCollecting = false;
                            const n = zhanYueDamagePool;
                            zhanYueDamagePool = 0;
                            if (n > 0) {
                                for (let i = 0; i < n; i++) { const c = drawCard(); if (c) user.hand.push(c); }
                                log(`斩月：${user.name} 摸 ${n} 张牌（本【杀】造成的伤害总数）`);
                            } else {
                                log(`斩月：本【杀】未造成伤害，不摸牌`);
                            }
                            refreshUI();
                        }, 1800);
                        refreshUI();
                        resolve();
                    });
                });
            } catch (e) {
                console.error('zhanYue error', e);
                log(`斩月：结算异常（${e && e.message ? e.message : e}）`);
                resolve();
            }
        });
    }

    // 【封天】其他角色的回合开始时
    function fengTianOnTurnStart(curPlayer) {
        return new Promise((resolve) => {
            const owner = players.find(p => p && p.isAlive && hasSkill(p, 'fengTian'));
            if (!owner || !curPlayer || !curPlayer.isAlive || curPlayer.id === owner.id) { resolve(); return; }
            // 神庞统的回合内禁止弃牌 → 封天无法发动
            if (isLuanFengTurn()) {
                log(`封天：神庞统的回合禁止弃牌，本回合无法发动封天`);
                resolve(); return;
            }
            if (owner.hand.length === 0) { resolve(); return; }
            const ask = () => new Promise(res => {
                // 封天：AI 只要手里有牌就弃置一张发动（不再要求手牌 >= 2）
                if (!owner.isHuman) { res(true); return; }
                requestHumanChoice(`封天：${curPlayer.name} 的回合开始，是否弃置一张牌对其发动封天？（若弃置的是【杀】，其所有技能失效，仅持恒技不受影响）`, [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
            });
            ask().then(yes => {
                if (!yes) { resolve(); return; }
                const pick = () => new Promise(res => {
                    // sp神关羽 AI：封天优先弃置【杀】（让其技能失效），没有杀再弃第一张
                    if (!owner.isHuman) { res(owner.hand.find(c => SHA_NAMES.includes(c.name)) || owner.hand[0]); return; }
                    requestHumanChoice('封天：选择弃置的牌', owner.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || null));
                });
                pick().then(card => {
                    if (!card) { resolve(); return; }
                    const idx = owner.hand.indexOf(card);
                    if (idx !== -1) owner.hand.splice(idx, 1);
                    discardPile.push(card); recordDiscard(owner, card); onCardLeaveHand(owner, card);
                    const isSha = SHA_NAMES.includes(card.name);
                    curPlayer.fengTianMark = { by: owner.id, shaVoid: isSha, drawDone: false, useDone: false };
                    if (isSha) { curPlayer.skillVoidTurn = true; log(`封天：${owner.name} 弃置【${card.name}】，${curPlayer.name} 的所有技能本回合失效（仅持恒技不受影响）`); }
                    else { log(`封天：${owner.name} 弃置【${card.name}】，本回合 ${curPlayer.name} 首次摸牌/使用牌时将被视为受到【杀】`); }
                    refreshUI();
                    resolve();
                });
            });
        });
    }

    // 封天：检查是否触发"视为使用【杀】"
    //  kind: 'draw' 首次摸牌 / 'discard' 首次弃牌 / 'use' 使用每种牌名的牌（每名字一次）
    function fengTianCheck(p, kind, cardName) {
        if (!p || !p.isAlive || !p.fengTianMark) return;
        const mark = p.fengTianMark;
        if (kind === 'draw') {
            if (mark.drawDone) return;
            mark.drawDone = true;
        } else if (kind === 'discard') {
            if (mark.discardDone) return;
            mark.discardDone = true;
        } else if (kind === 'use') {
            if (!cardName) return;
            if (!mark.usedNames) mark.usedNames = {};
            if (mark.usedNames[cardName]) return;
            mark.usedNames[cardName] = true;
        } else return;
        const kindLabel = kind === 'draw' ? '首次摸牌' : kind === 'discard' ? '首次弃牌' : `首次使用【${cardName}】`;
        log(`封天：${p.name} ${kindLabel}`);
        fengTianTriggerSha(p);
    }

    // 封天：视为对目标使用【杀】
    function fengTianTriggerSha(targetArg) {
        const target = targetArg || players[currentPlayerIndex];
        if (!target || !target.fengTianMark) return;
        const mark = target.fengTianMark;
        const owner = players[mark.by];
        if (!owner || !owner.isAlive) { target.fengTianMark = null; return; }
        const virtualSha = { name: '杀', type: 'basic', suit: '♠', point: '7', color: 'black', _fromFengTian: true };
        log(`封天：${owner.name} 视为对 ${target.name} 使用【杀】（可触发斩月）`);
        resolveSha(owner, target, virtualSha, true, false);
    }

    // ======================= 妖沈烬 =======================
    const SHENJIN_MISSIONS = ['ranLie', 'yanFeng', 'jueYan'];

    // 获知/更新使命技
    function shenJinHasMissions(p) { return p && p.skills && p.skills.indexOf('ranLie') !== -1; }

    // 【仇志】准备阶段：获得三个使命技
    function shenJinPrepare(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'chouZhi')) return;
        p.shenjinMissions = { ranLie: false, yanFeng: false, jueYan: false };
        if (!p.skills) p.skills = [];
        SHENJIN_MISSIONS.forEach(id => { if (p.skills.indexOf(id) === -1) p.skills.push(id); });
        log(`仇志：${p.name} 获得【燃烈】【炎锋】【绝焰】（使命技，本回合结束时会失去）`);
        refreshUI();
    }

    // 【仇志】结束阶段：失去所有非持恒技，并受到"未完成使命技数"点火焰伤害
    function shenJinEndPhase(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'chouZhi')) return;
        const ms = p.shenjinMissions || { ranLie: false, yanFeng: false, jueYan: false };
        const unfinished = SHENJIN_MISSIONS.filter(id => !ms[id]).length;
        shenJinLoseSkills(p);
        if (unfinished > 0) {
            log(`仇志：${p.name} 有 ${unfinished} 个使命技未完成，受到 ${unfinished} 点火焰伤害`);
            doDamage(p, unfinished, 'fire');
        } else {
            log(`仇志：${p.name} 的使命技全部完成，不受到伤害`);
        }
        refreshUI();
    }

    // 失去所有非持恒技（= 移除三个使命技）
    function shenJinLoseSkills(p) {
        if (!p || !p.skills) return;
        const lost = SHENJIN_MISSIONS.filter(id => p.skills.indexOf(id) !== -1);
        p.skills = p.skills.filter(id => SHENJIN_MISSIONS.indexOf(id) === -1);
        if (lost.length > 0) log(`仇志：${p.name} 失去【燃烈】【炎锋】【绝焰】`);
    }

    // 使命技完成标记
    function shenJinComplete(p, id) {
        if (!p.shenjinMissions) p.shenjinMissions = { ranLie: false, yanFeng: false, jueYan: false };
        p.shenjinMissions[id] = true;
        log(`使命技【${SKILLS[id] ? SKILLS[id].name : id}】成功！`);
    }

    // 选择任意名存活角色（逐个询问）
    function pickAnyPlayers(owner, title) {
        return new Promise((resolve) => {
            const all = players.filter(p => p.isAlive);
            if (all.length === 0) { resolve([]); return; }
            if (!owner || !owner.isHuman) {
                // 妖沈烬 AI 炎锋：按预设队列选（横置双方 / 不造成火焰伤害等）
                if (owner && Array.isArray(owner._yaoPickQueue) && owner._yaoPickQueue.length > 0) {
                    const preset = owner._yaoPickQueue.shift();
                    const list = (preset || []).filter(p => p && p.isAlive);
                    if (gameMode === 'ai' && owner && list.length > 0) {
                        aiDemoBusy = true;
                        aiDemoChoice(title, all.map(p => p.id === owner.id ? `${p.name}（自己）` : p.name), list.map(p => p.id === owner.id ? `${p.name}（自己）` : p.name)).then(() => { aiDemoBusy = false; resolve(list); });
                    } else resolve(list);
                    return;
                }
                const list = owner ? all.filter(p => aiIsEnemy(owner, p)) : all.slice();
                if (gameMode === 'ai' && owner && list.length > 0) {
                    aiDemoBusy = true;
                    aiDemoChoice(title, all.map(p => p.id === owner.id ? `${p.name}（自己）` : p.name), list.map(p => p.id === owner.id ? `${p.name}（自己）` : p.name)).then(() => { aiDemoBusy = false; resolve(list); });
                } else resolve(list);
                return;
            }
            const chosen = [];
            const askNext = (i) => {
                if (i >= all.length) { resolve(chosen); return; }
                requestHumanChoice(`${title}：是否选择 ${all[i].name}？`, [{ label: '是', value: true }, { label: '否', value: false }, { label: '结束选择', value: 'stop' }]).then(v => {
                    if (v === 'stop') { resolve(chosen); return; }
                    if (v) chosen.push(all[i]);
                    askNext(i + 1);
                });
            };
            askNext(0);
        });
    }

    // 【燃烈】令一名角色弃置任意张牌并摸等于其手牌数的牌，然后弃置三张；成功：三张花色均不同
    function ranLie() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'ranLie')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.usedRanLie) { log('燃烈：本回合已发动过'); return; }
        const others = players.filter(p => p.isAlive);
        const pickT = () => new Promise(res => {
            if (!self.isHuman) {
                const big = others.filter(p => p.hand.length >= 3);
                const pref = self._yaoRanLieTarget;
                const t0 = (pref && pref.isAlive && pref.hand.length >= 3) ? pref : (big.length ? (aiBestEnemy(self, p => big.indexOf(p) >= 0) || big[0]) : (others.find(p => p.hand.length >= 3) || others[0]));
                if (gameMode === 'ai' && t0) { aiDemoBusy = true; aiDemoChoice('燃烈：选择一名角色', others.map(p => p.name), t0.name).then(() => { aiDemoBusy = false; res(t0); }); }
                else res(t0);
                return;
            }
            requestHumanChoice('燃烈：选择一名角色', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
        });
        pickT().then(t => {
            if (!t) return;
            if (t.hand.length < 3) { log(`燃烈：${t.name} 手牌不足 3 张，跳过不发动`); return; }
            self.usedRanLie = true;
            const handN = t.hand.length;
            // 1) 自选弃置任意张（与贯石斧一样的手牌多选界面）
            const doDiscardAny = (cnt, done) => {
                if (cnt <= 0) { done(); return; }
                if (t.isHuman) {
                    requestHumanMultiSelect(t, t.hand.slice(), cnt, `燃烈：选择 ${cnt} 张手牌弃置`).then(sel => {
                        const picked = (sel && sel.length === cnt) ? sel : t.hand.slice(0, cnt);
                        discardHandCards(t, picked);
                        done();
                    });
                } else {
                    const pool = t.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b)).slice(0, cnt);
                    discardHandCards(t, pool);
                    done();
                }
            };
            const afterFirst = (cnt) => {
                // 2) 妖沈烬摸等于"该角色手牌数"的牌
                const drawN = t.hand.length;
                for (let i = 0; i < drawN; i++) { const c = drawCard(); if (c) self.hand.push(c); }
                log(`燃烈：${t.name} 弃置 ${cnt} 张（剩 ${t.hand.length} 张），${self.name} 摸 ${drawN} 张`);
                refreshUI();
                // 3) 妖沈烬再弃置三张（不足三张直接跳过）
                if (self.hand.length < 3) { log(`${self.name} 手牌不足 3 张，跳过"弃置三张"`); return; }
                const finishWith = (dropped) => {
                    log(`燃烈：${self.name} 弃置三张（${dropped.map(c => c.suit + c.name).join('、')}）`);
                    const suits = new Set(dropped.map(c => c.suit));
                    if (dropped.length === 3 && suits.size === 3) {
                        shenJinComplete(self, 'ranLie');
                        log(`燃烈：三张花色均不同 → 对 ${t.name} 造成 1 点火焰伤害`);
                        doDamage(t, 1, 'fire', self);
                        for (let k = 0; k < 2; k++) { const c = drawCard(); if (c) self.hand.push(c); }
                        log(`燃烈：${self.name} 摸两张牌`);
                    } else {
                        log(`燃烈：未成功（花色去重后 ${suits.size} 种）`);
                    }
                    refreshUI();
                };
                if (self.isHuman) {
                    requestHumanMultiSelect(self, self.hand.slice(), 3, '燃烈：选择 3 张手牌弃置（花色均不同则成功）').then(sel => {
                        const picked = (sel && sel.length === 3) ? sel : self.hand.slice(0, 3);
                        const dropped = picked.slice();
                        discardHandCards(self, picked);
                        finishWith(dropped);
                    });
                } else {
                    const pool = self.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b)).slice(0, 3);
                    const dropped = pool.slice();
                    discardHandCards(self, pool);
                    finishWith(dropped);
                }
            };
            // 询问弃置数量
            const pickN = () => new Promise(res => {
                if (!t.isHuman) { res(Math.max(0, Math.floor(handN / 2))); return; }
                // ★ 数量由【被选中的角色】决定（不是妖沈烬）→ 必须把 t 传进去，
                //   否则联机时询问会发给当前回合玩家（妖沈烬自己）
                requestHumanNumber(`燃烈：${t.name} 决定弃置几张牌（0~${handN}）`, 0, handN, t)
                    .then(v => res(Math.min(v || 0, handN)));
            });
            pickN().then(n => { doDiscardAny(n, () => afterFirst(n)); });
        });
    }

    // 【炎锋】选择一名角色和一个牌名，视为互相使用该牌名；成功：均因此受到伤害 → 获得铁索连环与火攻
    function yanFeng() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'yanFeng')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.usedYanFeng) { log('炎锋：本回合已发动过'); return; }
        const others = players.filter(p => p.isAlive && p.id !== self.id);
        if (others.length === 0) { log('炎锋：没有其他角色'); return; }
        const NAMES = ['杀', '火杀', '雷杀', '决斗', '火攻', '南蛮入侵', '万箭齐发', '顺手牵羊', '过河拆桥'];
        const pickT = () => new Promise(res => {
            if (!self.isHuman) {
                const pref = self._yaoPlanTarget;
                const t0 = (pref && pref.isAlive && others.indexOf(pref) >= 0) ? pref : (aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0]);
                if (gameMode === 'ai' && t0) { aiDemoBusy = true; aiDemoChoice('炎锋：选择一名角色', others.map(p => p.name), t0.name).then(() => { aiDemoBusy = false; res(t0); }); }
                else res(t0);
                return;
            }
            requestHumanChoice('炎锋：选择一名角色', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
        });
        pickT().then(t => {
            if (!t) return;
            const pickName = () => new Promise(res => {
                if (!self.isHuman) {
                    const n0 = self._yaoYanFengName || ((self.hand.filter(c => SHA_NAMES.includes(c.name)).length >= 2) ? '南蛮入侵' : (self.hand.some(c => c.name === '杀') ? '决斗' : '杀'));
                    if (gameMode === 'ai') { aiDemoBusy = true; aiDemoChoice('炎锋：选择一个牌名（视为互相对对方使用）', NAMES, n0).then(() => { aiDemoBusy = false; res(n0); }); }
                    else res(n0);
                    return;
                }
                requestHumanChoice('炎锋：选择一个牌名（视为互相对对方使用）', NAMES.map(n => ({ label: n, value: n }))).then(v => res(v || NAMES[0]));
            });
            pickName().then(nm => {
                self.usedYanFeng = true;
                // 妖沈烬 AI：对手血量>2 或自己血量<3 时不故意输掉炎锋的决斗
                if (!self.isHuman && nm === '决斗' && self._yaoYanFengMode && !(self.hp < 3 || (t && t.hp > 2))) {
                    yaoYanFengCtx = { selfId: self.id, tId: t.id };
                    if (self._yaoYanFengMode === 'b') self._yaoPickQueue = [[self, t], []];
                    else { const ents = players.filter(p => p.isAlive && aiIsEnemy(self, p)); self._yaoPickQueue = [ents, [t]]; }
                }
                const selfBefore = self.damageTakenCount || 0;
                const tBefore = t.damageTakenCount || 0;
                log(`炎锋：视为 ${t.name} 对 ${self.name} 使用【${nm}】`);
                resolveVirtualCard(t, self, nm).then(() => {
                    setTimeout(() => {
                        log(`炎锋：视为 ${self.name} 对 ${t.name} 使用【${nm}】`);
                        resolveVirtualCard(self, t, nm).then(() => {
                            setTimeout(() => {
                                const selfHurt = (self.damageTakenCount || 0) > selfBefore;
                                const tHurt = (t.damageTakenCount || 0) > tBefore;
                                if (selfHurt && tHurt) {
                                    shenJinComplete(self, 'yanFeng');
                                    // 成功：令任意名角色横置，然后对任意名角色造成 1 点火焰伤害
                                    pickAnyPlayers(self, '炎锋：令哪些角色横置（铁索连环状态）').then(list => {
                                        list.forEach(p => { chainedPlayers.add(p.id); log(`炎锋：${p.name} 被横置`); });
                                        refreshUI();
                                        pickAnyPlayers(self, '炎锋：对哪些角色造成 1 点火焰伤害').then(list2 => {
                                            list2.forEach(p => { log(`炎锋：对 ${p.name} 造成 1 点火焰伤害`); doDamage(p, 1, 'fire', self); });
                                            refreshUI();
                                        });
                                    });
                                } else {
                                    log(`炎锋：未成功（你${selfHurt ? '已' : '未'}受伤，对方${tHurt ? '已' : '未'}受伤）`);
                                }
                                yaoYanFengCtx = null;
                                self._yaoYanFengMode = null;
                                refreshUI();
                            }, DAMAGE_FX_MS + 700);
                        });
                    }, 700);
                });
            });
        });
    }

    // 【绝焰】展示牌堆顶其体力值张牌，视为其对你使用其中所有伤害牌；成功（受到至少2点伤害）→ 选一项，对方执行另一项
    function jueYan() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'jueYan')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.usedJueYan) { log('绝焰：本回合已发动过'); return; }
        const others = players.filter(p => p.isAlive);   // 可以选择自己
        if (others.length === 0) { log('绝焰：没有可选角色'); return; }
        const pickT = () => new Promise(res => {
            if (!self.isHuman) {
                const pref = self._yaoJueYanTarget;
                const t0 = (pref && pref.isAlive && others.indexOf(pref) >= 0) ? pref : (aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0]);
                if (gameMode === 'ai' && t0) { aiDemoBusy = true; aiDemoChoice('绝焰：选择一名角色（可选自己）', others.map(p => p.id === self.id ? `${p.name}（自己）` : p.name), t0.id === self.id ? `${t0.name}（自己）` : t0.name).then(() => { aiDemoBusy = false; res(t0); }); }
                else res(t0);
                return;
            }
            requestHumanChoice('绝焰：选择一名角色（可选自己）', others.map(p => ({ label: p.id === self.id ? `${p.name}（自己）` : p.name, value: p }))).then(v => res(v || null));
        });
        pickT().then(t => {
            if (!t) return;
            self.usedJueYan = true;
            const n = Math.max(1, Math.min(10, Math.floor(t.hp || 1)));
            const revealed = deckPile.splice(Math.max(0, deckPile.length - n), n).reverse();   // 牌堆顶
            log(`绝焰：展示牌堆顶 ${revealed.length} 张 —— ${revealed.map(c => c.name).join('、')}`);
            const DMG_CARDS = ['杀', '火杀', '雷杀', '决斗', '火攻', '南蛮入侵', '万箭齐发'];
            const dmgNames = revealed.filter(c => DMG_CARDS.includes(c.name)).map(c => c.name);
            revealed.forEach(c => discardPile.push(c));   // 展示后置入弃牌堆
            refreshUI();
            if (dmgNames.length === 0) { log('绝焰：其中没有伤害牌，未成功'); return; }
            const before = self.damageTakenCount || 0;
            const seq = (i) => {
                if (i >= dmgNames.length) {
                    setTimeout(() => {
                        const taken = (self.damageTakenCount || 0) - before;
                        if (taken >= 1) {
                            shenJinComplete(self, 'jueYan');
                            const pickOpt = () => new Promise(res => {
                                if (!self.isHuman) {
                                    const o0 = self._yaoJueYanOpt || 1;
                                    if (gameMode === 'ai') { aiDemoBusy = true; aiDemoChoice('绝焰：成功！选一项（另一项由对方执行；摸六张牌的人受到3点火焰伤害）', ['① 我摸六张牌', '② 对方摸六张牌'], o0 === 2 ? '② 对方摸六张牌' : '① 我摸六张牌').then(() => { aiDemoBusy = false; res(o0); }); }
                                    else res(o0);
                                    return;
                                }
                                requestHumanChoice('绝焰：成功！选一项（另一项由对方执行；摸六张牌的人受到3点火焰伤害）', [{ label: '① 我摸六张牌', value: 1 }, { label: '② 对方摸六张牌', value: 2 }]).then(v => res(v || 1));
                            });
                            pickOpt().then(opt => {
                                if (opt === 1) {
                                    // 我执行①摸六张；对方执行②→ 摸六张的人（我）受到 3 点火焰伤害（视为沈烬造成）
                                    for (let k = 0; k < 6; k++) { const c = drawCard(); if (c) self.hand.push(c); }
                                    log(`绝焰：${self.name} 摸六张牌；执行①的 ${self.name} 受到 3 点火焰伤害（视为${self.name}造成）`);
                                    doDamage(self, 3, 'fire', self);
                                } else {
                                    // 对方执行①摸六张 → 摸六张的人（对方）受到 3 点火焰伤害（视为沈烬造成）
                                    for (let k = 0; k < 6; k++) { const c = drawCard(); if (c) t.hand.push(c); }
                                    log(`绝焰：${t.name} 摸六张牌；执行①的 ${t.name} 受到 3 点火焰伤害（视为${self.name}造成）`);
                                    doDamage(t, 3, 'fire', self);
                                }
                                refreshUI();
                            });
                        } else {
                            log(`绝焰：受到 ${taken} 点伤害，未达成成功条件（需≥1）`);
                        }
                    }, DAMAGE_FX_MS + 700);
                    return;
                }
                log(`绝焰：视为 ${t.name} 对 ${self.name} 使用【${dmgNames[i]}】`);
                // 第一张伤害牌：被使用的妖沈烬不能响应（不能出闪/无懈，八卦阵也不发动）
                if (i === 0) self._jueYanNoResponse = true;
                resolveVirtualCard(t, self, dmgNames[i]).then(() => {
                    if (i === 0) self._jueYanNoResponse = false;
                    setTimeout(() => seq(i + 1), 500);
                });
            };
            if (gameMode === 'ai' && revealed.length > 0) {
                aiDemoBusy = true;
                aiDemoChoice(`绝焰：展示牌堆顶 ${revealed.length} 张`, revealed.map(c => `${c.suit}${c.point} ${c.name}`), dmgNames.length ? `${revealed.find(c => c.name === dmgNames[0])?.suit || ''}${revealed.find(c => c.name === dmgNames[0])?.point || ''} ${dmgNames[0]}` : null)
                    .then(() => { aiDemoBusy = false; seq(0); });
            } else seq(0);
        });
    }

    // 全局展示一张判定牌（约 0.5 秒后自动消失）
    function showJudgeCardFx(card) {
        if (!card) return;
        // 联机：把判定结果发给客户端展示
        try { io.emit({ t: 'judge', seat: currentPlayerIndex, card: { suit: card.suit, point: card.point, name: card.name } }); } catch (e) {}
        document.querySelectorAll('.judge-show').forEach(el => el.remove());
        const el = document.createElement('div');
        el.className = 'judge-show';
        el.innerHTML = `<div class="js-suit">${card.suit}${card.point}</div><div class="js-name">${card.name}</div>`;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 700);
    }

    // 全局展示一张被销毁的牌，然后在这张牌本身上播放"癫狂屠戮"同款爆炸特效
    function showCardExplodeFx(card, player) {
        if (!card) return;
        document.querySelectorAll('.judge-show').forEach(el => el.remove());
        const el = document.createElement('div');
        el.className = 'judge-show card-explode';
        el.innerHTML = `<div class="js-suit">${card.suit || ''}${card.point || ''}</div><div class="js-name">${card.name}</div>`;
        document.body.appendChild(el);
        // 牌展示大约 0.45 秒后，就在这张牌的位置炸开（与癫狂屠戮同款粒子 + 冲击环）
        const cardPos = { x: window.innerWidth / 2, y: window.innerHeight * 0.42 };
        setTimeout(() => { showBurstParticlesAt(cardPos); }, 450);
        setTimeout(() => { el.remove(); }, 1000);
    }

    // 神旋专属特效：白色粒子旋转汇聚到一点，然后炸开
    function playShenXuanFx(target) {
        const pos = getPlayerCardPosition(target) || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        const box = document.createElement('div');
        box.className = 'shenxuan-fx';
        box.style.left = pos.x + 'px';
        box.style.top = pos.y + 'px';
        const count = 22;
        for (let i = 0; i < count; i++) {
            const p = document.createElement('div');
            p.className = 'sx-p';
            const a0 = (i / count) * Math.PI * 2;
            const r0 = 80 + Math.random() * 50;
            const a1 = a0 + 1.1;            // 旋转约 63°
            const r1 = r0 * 0.5;
            p.style.setProperty('--sx', Math.round(Math.cos(a0) * r0) + 'px');
            p.style.setProperty('--sy', Math.round(Math.sin(a0) * r0) + 'px');
            p.style.setProperty('--mx', Math.round(Math.cos(a1) * r1) + 'px');
            p.style.setProperty('--my', Math.round(Math.sin(a1) * r1) + 'px');
            p.style.animationDelay = (Math.random() * 0.08) + 's';
            box.appendChild(p);
        }
        const core = document.createElement('div');
        core.className = 'sx-core';
        box.appendChild(core);
        document.body.appendChild(box);
        // 汇聚完成后 → 白色爆炸
        setTimeout(() => {
            showBurstParticlesAt(pos, ['#ffffff', '#eaf6ff', '#cfe8ff', '#ffffff']);
            box.remove();
        }, 520);
    }

    // 把"某个牌名的牌"视为由 user 对 target 使用，并完整走该牌名的结算流程
    function resolveVirtualCard(user, target, name) {
        const card = { name: name, suit: '♠', point: '7', color: 'black' };
        try {
            if (SHA_NAMES.includes(name)) return resolveSha(user, target, card, true, name === '火杀');
            if (name === '决斗') return resolveDuel(user, target);
            if (name === '火攻') return useHuoGong(user, target);
            if (name === '南蛮入侵' || name === '万箭齐发') return resolveAreaEffect(user, name);
            if (name === '顺手牵羊') return pickTargetCard(user, target, 'snatch');
            if (name === '过河拆桥') return pickTargetCard(user, target, 'dismantle');
            if (name === '无中生有') { for (let i = 0; i < 2; i++) { const c = drawCard(); if (c) target.hand.push(c); } log(`${target.name} 摸两张牌`); refreshUI(); return Promise.resolve(); }
            if (name === '桃') { if (target.hp < target.maxHp) { target.hp = Math.min(target.maxHp, target.hp + 1); log(`${target.name} 回复 1 点体力`); refreshUI(); } return Promise.resolve(); }
            return Promise.resolve();
        } catch (e) {
            console.error('resolveVirtualCard error', e);
            return Promise.resolve();
        }
    }

    // ======================= 狸逝冥 =======================
    // 通用：从手牌中挑一张满足条件的牌弃置（返回被弃的牌）
    function pickDiscardForEffect(owner, title, filterFn) {
        return new Promise(res => {
            const pool = owner.hand.filter(filterFn || (() => true));
            if (pool.length === 0) { res(null); return; }
            if (!owner.isHuman) { res(pool.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b))[0]); return; }
            requestHumanChoice(title, pool.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || pool[0]));
        });
    }
    function doDiscardCard(owner, card) {
        if (!owner || !card) return;
        const i = owner.hand.indexOf(card);
        if (i === -1) return;
        owner.hand.splice(i, 1);
        discardPile.push(card); recordDiscard(owner, card); onCardLeaveHand(owner, card);
        log(`${owner.name} 弃置【${card.name}】`);
    }
    function cardIsRed(c) { return c.color ? c.color === 'red' : (c.suit === '♥' || c.suit === '♦'); }
    function cardIsBlack(c) { return c.color ? c.color === 'black' : (c.suit === '♠' || c.suit === '♣'); }

    // 【推碑】一名角色的回合开始前：摸两张牌并跳过其回合（限定技）
    function tuiBeiTry(curPlayer) {
        return new Promise((resolve) => {
            const owner = players.find(p => p && p.isAlive && hasSkill(p, 'tuiBei'));
            if (!owner || !curPlayer || !curPlayer.isAlive || curPlayer.id === owner.id) { resolve(false); return; }
            if (owner.tuiBeiUsed) { resolve(false); return; }
            const ask = () => new Promise(res => {
                if (!owner.isHuman) { res(owner.hand.some(cardIsRed) && owner.hand.some(cardIsBlack)); return; }
                requestHumanChoice(`推碑：是否发动？（弃置两张颜色不同的牌并跳过 ${curPlayer.name} 的回合；限定技）`, [{ label: '发动推碑', value: true }, { label: '不发动', value: false }]).then(v => res(!!v));
            });
            ask().then(yes => {
                if (!yes) { resolve(false); return; }
                // 代价：弃置两张颜色不同的牌
                const reds = owner.hand.filter(cardIsRed);
                const blacks = owner.hand.filter(cardIsBlack);
                if (reds.length === 0 || blacks.length === 0) {
                    log('推碑：需要有一红一黑两张手牌才能发动');
                    resolve(false); return;
                }
                owner.tuiBeiUsed = true;
                owner.tuiBeiSkippedId = curPlayer.id;
                // 若待插入的额外回合正好是这名要被跳过的角色，直接取消，避免"跳过却立刻又轮到他"
                if (pendingExtraTurnPlayer === curPlayer.id) {
                    pendingExtraTurnPlayer = null;
                    log(`推碑：${curPlayer.name} 本来有一次待插入的额外回合，随本次跳过一并取消`);
                }
                const finish = () => {
                    log(`推碑：${owner.name} 跳过 ${curPlayer.name} 的回合（此后受到伤害时，该回合结束后 ${curPlayer.name} 获得一个额外回合，推碑重制）`);
                    refreshUI();
                    resolve(true);
                };
                pickDiscardForEffect(owner, '推碑：选择一张红色（♥/♦）的牌弃置', cardIsRed).then(redCard => {
                    if (redCard) doDiscardCard(owner, redCard);
                    pickDiscardForEffect(owner, '推碑：选择一张黑色（♠/♣）的牌弃置', cardIsBlack).then(blackCard => {
                        if (blackCard) doDiscardCard(owner, blackCard);
                        finish();
                    });
                });
            });
        });
    }

    // 【推碑】受到伤害后：记录待插入的额外回合，并重制技能
    function tuiBeiOnDamaged(p) {
        if (!p || !hasSkill(p, 'tuiBei')) return;
        if (p.tuiBeiSkippedId === null || p.tuiBeiSkippedId === undefined) return;
        pendingExtraTurnPlayer = p.tuiBeiSkippedId;
        p.tuiBeiSkippedId = null;
        p.tuiBeiUsed = false;
        log(`推碑：${p.name} 受到伤害 → 本回合结束后 ${players[pendingExtraTurnPlayer] ? players[pendingExtraTurnPlayer].name : '跳过者'} 将获得一个额外回合，推碑已重制`);
        refreshUI();
    }

    // 【渭水】受到有来源伤害且手牌>2：给伤害者两张牌并免疫该伤害，获得2个渭水标记
    // 返回 true 表示已免疫（调用方不再结算伤害）
    function weiShuiTry(target, attacker) {
        if (!target || !target.isAlive || !hasSkill(target, 'weiShui')) return false;
        if (!attacker || attacker.id === target.id) return false;
        if (target.weiShuiUsedThisTurn) return false;   // 每回合限一次
        if (target.hand.length < 2) return false;   // 手牌数 ≥ 2 即可发动
        const finish = (cards) => {
            const picked = (cards && cards.length >= 2) ? cards.slice(0, 2) : target.hand.slice(0, 2);
            picked.forEach(c => {
                const i = target.hand.indexOf(c);
                if (i !== -1) { target.hand.splice(i, 1); attacker.hand.push(c); log(`渭水：${target.name} 将【${c.name}】交给 ${attacker.name}`); }
            });
            // 渭水标记统一由狸逝冥获得（夺位把渭水给了别人时，标记仍归狸逝冥）
            const markOwner = players.find(p => p && p.isAlive && hasSkill(p, 'tuiBei')) || target;
            markOwner.weiShuiMarks = (markOwner.weiShuiMarks || 0) + 2;
            target.weiShuiUsedThisTurn = true;   // 每回合限一次
            log(`渭水：${target.name} 免疫了这次伤害，${markOwner.name} 获得 2 个渭水标记（当前 ${markOwner.weiShuiMarks}）`);
            refreshUI();
        };
        if (target.isHuman) {
            requestHumanMultiSelect(target, target.hand.slice(), 2, `渭水：选择 2 张牌交给 ${attacker.name}（免疫此次伤害）`).then(sel => finish(sel && sel.length === 2 ? sel : target.hand.slice(0, 2)));
        } else {
            const pool = target.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b)).slice(0, 2);
            finish(pool);
        }
        return true;
    }

    // 【渭水】使用/打出牌时，若有渭水标记则消耗 1 个并摸两张牌
    function weiShuiOnUse(player) {
        if (!player || !player.isAlive) return;
        if (!hasSkill(player, 'weiShui')) return;
        const marks = player.weiShuiMarks || 0;
        if (marks <= 0) return;
        player.weiShuiMarks = marks - 1;   // 触发一次消耗 1 个标记
        for (let i = 0; i < 2; i++) { const c = drawCard(); if (c) player.hand.push(c); }
        log(`渭水：${player.name} 使用/打出牌，消耗 1 个渭水标记（剩 ${player.weiShuiMarks}）→ 摸两张牌`);
        refreshUI();
    }

    // 【夺位】出牌阶段：令一名角色获得"渭水"并对其造成1点伤害
    function duoWei() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'duoWei')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.duoWeiUsedThisTurn) { log('夺位：本回合已发动过'); return; }
        const others = players.filter(p => p.isAlive && p.id !== self.id);
        if (others.length === 0) { log('夺位：没有其他角色'); return; }
        const pickT = () => new Promise(res => {
            if (!self.isHuman) { res(aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0]); return; }
            requestHumanChoice('夺位：选择一名角色（其获得渭水并受到1点伤害）', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
        });
        pickT().then(t => {
            if (!t) return;
            if (self.hand.length === 0) { log('夺位：需要弃置一张牌才能发动'); return; }
            pickDiscardForEffect(self, '夺位：选择一张牌弃置（发动代价）').then(cost => {
                if (!cost) return;
                self.duoWeiUsedThisTurn = true;
                doDiscardCard(self, cost);
                if (!t.skills) t.skills = [];
                if (t.skills.indexOf('weiShui') === -1) { t.skills.push('weiShui'); t.weiShuiTempGrant = turnCounter; log(`夺位：${t.name} 获得【渭水】（只持续到本回合结束）`); }
                else { log(`夺位：${t.name} 已经拥有【渭水】`); }
                doDamage(t, 1, 'normal', self);
                refreshUI();
            });
        });
    }

    // ======================= 曹秀康 =======================
    const CHUIFENG_TRICKS = ['无中生有', '顺手牵羊', '过河拆桥', '决斗', '火攻', '南蛮入侵', '万箭齐发', '桃园结义', '铁索连环', '借刀杀人',
                             '杀', '火杀', '雷杀', '桃', '酒'];   // 支持基本牌名

    // 【吹锋】把一张牌当任意牌名（非延时锦囊 / 基本牌）使用并判定，若类别不同则使用失败
    function chuiFeng() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'chuiFeng')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.hand.length === 0) { log('吹锋：没有手牌'); return; }
        if (!self.chuiFengUsed) self.chuiFengUsed = {};
        const avail = CHUIFENG_TRICKS.filter(n => !self.chuiFengUsed[n]);
        if (avail.length === 0) { log('吹锋：本回合所有牌名都已用过'); return; }
        const pickName = () => new Promise(res => {
            if (!self.isHuman) {
                const _av = aiChuiFengAvail(self);
                const cfPri = ['无中生有', '桃', '无懈可击', '杀', '决斗', '火攻', '顺手牵羊', '过河拆桥', '乐不思蜀', '兵粮寸断', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义', '借刀杀人', '铁索连环', '闪', '酒'];
                const nm0 = cfPri.find(n => _av.indexOf(n) !== -1) || _av[0] || null;
                if (!nm0) { res(null); return; }
                if (gameMode === 'ai') { aiDemoBusy = true; aiDemoChoice('吹锋：选择要当作的牌名', _av, nm0).then(() => { aiDemoBusy = false; res(nm0); }); }
                else res(nm0);
                return;
            }
            requestHumanChoice('吹锋：选择要当作的牌名（锦囊/基本牌，每回合每牌名限一次）', avail.map(n => ({ label: n, value: n }))).then(v => res(v || null));
        });
        pickName().then(nm => {
            if (!nm) return;
            const pickCard = () => new Promise(res => {
                if (!self.isHuman) {
                    const wantType = (SHA_NAMES.includes(nm) || nm === '桃' || nm === '酒') ? 'basic' : 'trick';
                    const spam = aiChuiFengSpam(self);
                    const knownTop = ((self.touSongCount || 0) > 0 && deckPile.length > 0) ? deckPile[deckPile.length - 1] : null;
                    const typeRank = { basic: 0, trick: 1, equip: 2 };
                    let pool = self.hand.slice();
                    let card0;
                    if (knownTop) {
                        const sameTop = pool.filter(c => c.type === knownTop.type);
                        if (sameTop.length) pool = sameTop;
                        pool.sort((a, b) => aiCardValue(a) - aiCardValue(b));
                        card0 = pool[0];
                    } else if (spam) {
                        pool.sort((a, b) => ((typeRank[a.type] === undefined ? 9 : typeRank[a.type]) - (typeRank[b.type] === undefined ? 9 : typeRank[b.type])) || (aiCardValue(a) - aiCardValue(b)));
                        card0 = pool[0];
                    } else {
                        const same = pool.filter(c => c.type === wantType).sort((a, b) => aiCardValue(a) - aiCardValue(b));
                        card0 = same[0] || pool.sort((a, b) => aiCardValue(a) - aiCardValue(b))[0];
                    }
                    if (!card0) { res(null); return; }
                    if (gameMode === 'ai') { aiDemoBusy = true; aiDemoChoice(`吹锋：选择一张牌当作【${nm}】使用`, self.hand.map(c => `${c.suit}${c.point} ${c.name}`), `${card0.suit}${card0.point} ${card0.name}`).then(() => { aiDemoBusy = false; res(card0); }); }
                    else res(card0);
                    return;
                }
                requestHumanChoice(`吹锋：选择一张牌当作【${nm}】使用`, self.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(v => res(v || null));
            });
            pickCard().then(card => {
                if (!card) return;
                self.chuiFengUsed[nm] = true;
                const origType = card.type;
                const i = self.hand.indexOf(card);
                if (i !== -1) self.hand.splice(i, 1);
                discardPile.push(card); recordDiscard(self, card); onCardLeaveHand(self, card);
                // 判定
                const judgeCard = drawCard();
                if (!judgeCard) { log('吹锋：牌堆空了，判定失败'); refreshUI(); return; }
                discardPile.push(judgeCard); recordDiscard(self, judgeCard);
                const judgeName = judgeCard.name;
                log(`吹锋：${self.name} 把【${card.name}】当作【${nm}】使用，判定牌为 ${judgeCard.suit}${judgeCard.point} ${judgeName}`);
                showJudgeCardFx(judgeCard);   // 全局展示判定牌
                afterJudgeHook(self);         // 天妒：判定后（吹锋也算判定）
                const judgeType = judgeCard.type;
                const fail = judgeType !== origType;
                // 判定牌类别与所用牌类别不同 → 使用失败
                if (fail) { log(`吹锋：判定牌类别（${judgeType}）与所用牌类别（${origType}）不同 → 此牌使用失败`); refreshUI(); return; }
                log(`吹锋：判定通过，【${nm}】正常结算`);
                self.chuiFengLastUsed = nm;   // 记录吹锋上次成功使用的牌名（投颂·今 参照此牌）
                onCardUsed(self, false, card, []);
                // 杀类：需要目标
                if (SHA_NAMES.includes(nm)) {
                    const others = players.filter(p => p.isAlive && p.id !== self.id);
                    if (others.length === 0) { log('吹锋：没有可指定的目标'); refreshUI(); return; }
                    const pickT = () => new Promise(res => {
                        if (!self.isHuman) { res(aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0]); return; }
                        requestHumanChoice(`吹锋：选择【${nm}】的目标`, others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
                    });
                    pickT().then(t => {
                        if (!t) { refreshUI(); return; }
                        const virtualSha = { name: nm, type: 'basic', suit: '♠', point: '7', color: 'black' };
                        log(`吹锋：${self.name} 视为对 ${t.name} 使用【${nm}】`);
                        resolveSha(self, t, virtualSha, true, nm === '火杀').then(() => refreshUI());
                    });
                    return;
                }
                // 桃：回复1点体力
                if (nm === '桃') {
                    if (self.hp < self.maxHp) { self.hp = Math.min(self.maxHp, self.hp + 1); triggerFengLiao(self, self, 1); log(`吹锋：${self.name} 视为使用【桃】，回复 1 点体力`); }
                    else log('吹锋：体力已满，【桃】没有效果');
                    refreshUI(); return;
                }
                // 酒：本回合下一张【杀】伤害 +1
                if (nm === '酒') {
                    self.wineBuff = true; wineUsedThisTurn = true;
                    log(`吹锋：${self.name} 视为使用【酒】，下一张【杀】伤害+1`);
                    refreshUI(); return;
                }
                // 需要目标的选择目标
                const needTarget = ['顺手牵羊', '过河拆桥', '决斗', '火攻', '借刀杀人'].indexOf(nm) !== -1;
                if (needTarget) {
                    const others = players.filter(p => p.isAlive && p.id !== self.id);
                    if (others.length === 0) { log('吹锋：没有可指定的目标'); refreshUI(); return; }
                    const pickT = () => new Promise(res => {
                        if (!self.isHuman) { res(aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0]); return; }
                        requestHumanChoice(`吹锋：选择【${nm}】的目标`, others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null));
                    });
                    pickT().then(t => { if (t) resolveVirtualCard(self, t, nm).then(() => refreshUI()); });
                } else {
                    resolveVirtualCard(self, self, nm).then(() => refreshUI());
                }
            });
        });
    }

    // 把一张牌从所有区域取出（手牌 / 装备区 / 判定区 / 弃牌堆），供"置于牌堆顶"类效果使用
    function takeCardFromAllZones(card) {
        if (!card) return;
        players.forEach(pp => {
            if (!pp) return;
            const hi = pp.hand.indexOf(card);
            if (hi !== -1) pp.hand.splice(hi, 1);
            ['weapon', 'armor', 'jia1', 'jian1', 'treasure'].forEach(slot => {
                if (pp.equipment && pp.equipment[slot] === card) pp.equipment[slot] = null;
            });
            const ji = pp.judgeArea.indexOf(card);
            if (ji !== -1) pp.judgeArea.splice(ji, 1);
        });
        const di = discardPile.indexOf(card);
        if (di !== -1) discardPile.splice(di, 1);
    }

    // 【投颂】记录类别：连续使用两张类别不同的牌 → 触发
    function touSongOnCardUsed(p, card) {
        if (!p || !p.isAlive || !hasSkill(p, 'touSong') || !card) return;
        const t = card.type;
        if (p.touSongLastType && p.touSongLastType !== t) {
            const prevName = p.touSongLastName;
            const prevCard = p.touSongLastCard;
            p.touSongLastType = null; p.touSongLastName = null; p.touSongLastCard = null;
            log(`投颂：${p.name} 连续使用两张类别不同的牌 → 触发【${p.touSongState}】`);
            p.touSongCount = (p.touSongCount || 0) + 1;
            if (p.touSongState === '昔') {
                // 昔：将这两张牌依次置于牌堆顶，并对一名不为体力最小者造成 1 点伤害
                // 注意：装备牌在装备区、延时锦囊在判定区，必须先把它从原区域取出再放回牌堆
                const placed = [];
                [prevCard, card].forEach(c => {
                    if (!c) return;
                    takeCardFromAllZones(c);
                    deckPile.push(c);          // 依次压到牌堆顶（后压的在最上面）
                    placed.push(c.name);
                });
                log(`投颂·昔：${placed.map(n => '【' + n + '】').join('、')} 依次置于牌堆顶`);
                if (typeof updateDeckCount === 'function') updateDeckCount();
                const alive = players.filter(x => x.isAlive);
                if (alive.length === 0) { refreshUI(); return; }
                const minHp = Math.min(...alive.map(x => x.hp));
                let cands = alive.filter(x => x.hp > minHp);
                if (cands.length === 0) {
                    // 没有"不为体力最小者"的角色时，改为任选一名角色造成伤害
                    log('投颂·昔：没有不为体力最小者的角色，改为任选一名角色造成伤害');
                    cands = alive.slice();
                }
                const pickT = () => new Promise(res => {
                    if (!p.isHuman) { res(aiBestEnemy(p, x => cands.indexOf(x) >= 0) || cands[0]); return; }
                    requestHumanChoice('投颂·昔：对一名角色造成 1 点伤害', cands.map(x => ({ label: x.name, value: x }))).then(v => res(v || cands[0]));
                });
                pickT().then(t2 => { if (t2) { log(`投颂·昔：对 ${t2.name} 造成 1 点伤害`); doDamage(t2, 1, 'normal', p); } refreshUI(); });
            } else {
                // 今：视为使用一张牌名 = 吹锋上次使用的牌；没有记录时才用"上次成功使用的牌"
                const cfName = p.chuiFengLastUsed || null;
                const useName = cfName || prevName;
                const unusable = !useName || ['闪', '无懈可击', '桃', '酒'].indexOf(useName) !== -1;
                if (unusable) { log(`投颂·今：可参照的牌为【${useName || '未知'}】，无法再次使用，不触发`); refreshUI(); return; }
                log(`投颂·今：${cfName ? '以吹锋上次使用的【' + cfName + '】为准' : '（吹锋无记录，改用上次成功使用的【' + prevName + '】）'}`);
                const needTarget = SHA_NAMES.includes(useName) || ['决斗', '火攻', '顺手牵羊', '过河拆桥', '借刀杀人'].indexOf(useName) !== -1;
                const doUse = (t2) => {
                    log(`投颂·今：视为使用【${useName}】（无视次数与距离限制，不消耗本回合出杀次数）`);
                    if (SHA_NAMES.includes(useName)) {
                        const virtualSha = { name: useName, type: 'basic', suit: '♠', point: '7', color: 'black' };
                        // 无视距离/次数：直接调 resolveSha，不经过距离与次数校验，也不改 shaUsedThisTurn
                        resolveSha(p, t2, virtualSha, true, useName === '火杀', true);
                    } else {
                        resolveVirtualCard(p, t2, useName);
                    }
                    refreshUI();
                };
                if (!needTarget) { doUse(p); return; }
                const others = players.filter(x => x.isAlive && x.id !== p.id);
                if (others.length === 0) { refreshUI(); return; }
                const pickT = () => new Promise(res => {
                    if (!p.isHuman) { res(aiBestEnemy(p, x => others.indexOf(x) >= 0) || others[0]); return; }
                    requestHumanChoice(`投颂·今：选择【${prevName}】的目标`, others.map(x => ({ label: x.name, value: x }))).then(v => res(v || null));
                });
                pickT().then(t2 => { if (t2) doUse(t2); });
            }
        } else {
            p.touSongLastType = t;
            p.touSongLastName = card.name;
            p.touSongLastCard = card;
        }
    }

    // 【投颂】移志：对自己造成伤害时，昔 → 今
    function touSongYiZhi(target, attacker) {
        if (!target || !hasSkill(target, 'touSong')) return;
        if (!attacker || attacker.id !== target.id) return;
        if (target.touSongState === '今') return;
        target.touSongState = '今';
        log(`投颂：${target.name} 对自己造成伤害 → 移志（改为【今】效果）`);
        // 从牌堆底摸三张牌（deckPile[0] 为牌堆底）
        for (let i = 0; i < 3; i++) {
            const c = deckPile.length > 0 ? deckPile.shift() : null;
            if (c) target.hand.push(c);
        }
        log(`投颂：${target.name} 移志时从牌堆底摸三张牌`);
        refreshUI();
    }

    // ======================= 异沈烬 =======================
    const SHEN_HE_STATES = ['阳', '阴', '乾', '坤'];

    function shenPickOther(p) {
        const others = players.filter(x => x.isAlive && x.id !== p.id);
        if (others.length === 0) return null;
        return aiBestEnemy(p, x => x.id !== p.id) || others[0];
    }

    // 神粘：回合外每回合首次被指定为目标时，使用一张完全相同的牌（目标仅当前回合角色）
    function shenZhanTry(user, target, sourceName, sourceCard) {
        const owner = players.find(p => p && p.isAlive && hasSkill(p, 'shenZhan'));
        if (!owner || !target || target.id !== owner.id) return;
        if (currentPlayerIndex === owner.id) return;             // 自己的回合不触发
        if (!sourceCard) return;
        if (owner.shenZhanUsedTurn === turnCounter) return;
        owner.shenZhanUsedTurn = turnCounter;
        const cur = players[currentPlayerIndex];
        if (!cur || !cur.isAlive) return;
        // 凭空生成一张与该牌花色点数牌名完全相同的牌（不消耗手牌）
        const same = { name: sourceCard.name, type: sourceCard.type, suit: sourceCard.suit, point: sourceCard.point, color: sourceCard.color };
        log(`神粘：${owner.name} 凭空使用一张同款【${same.name}】（${same.suit}${same.point}），目标仅为当前回合角色 ${cur.name}`);
        if (SHA_NAMES.includes(same.name)) resolveSha(owner, cur, same, true, same.name === '火杀');
        else resolveVirtualCard(owner, cur, same.name);
        refreshUI();
    }

    // 神喝：四转换技（每回合每种花色首次使用牌时触发）
    function shenHeOnCardUsed(player, card) {
        if (!player || !player.isAlive || !hasSkill(player, 'shenHe') || !card) return;
        const suit = card.suit;
        if (!suit) return;
        if (!player.shenHeSuits) player.shenHeSuits = {};
        if (player.shenHeSuits[suit]) return;
        player.shenHeSuits[suit] = true;
        const st = player.shenHeState || '阳';
        log(`神喝·${st}：${player.name} 本回合首次使用 ${suit} 花色的牌`);
        if (st === '阳') {
            for (let i = 0; i < 2; i++) { const c = drawCard(); if (c) player.hand.push(c); }
            log(`神喝·阳：${player.name} 摸两张牌`);
        } else if (st === '阴') {
            const t = shenPickOther(player);
            if (t) { log(`神喝·阴：对 ${t.name} 造成 1 点伤害`); doDamage(t, 1, 'normal', player); }
        } else if (st === '乾') {
            const t = shenPickOther(player);
            if (t && t.hand.length > 0) {
                const n = Math.min(2, t.hand.length);
                for (let i = 0; i < n; i++) {
                    let idx = 0;
                    t.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(t.hand[idx])) idx = k; });
                    const c = t.hand.splice(idx, 1)[0];
                    discardPile.push(c); recordDiscard(t, c); onCardLeaveHand(t, c);
                }
                log(`神喝·乾：弃置 ${t.name} 的 ${n} 张手牌`);
            }
        } else {
            player.maxHp = Math.max(1, (player.maxHp || 1) - 1);
            if (player.hp > player.maxHp) player.hp = player.maxHp;
            log(`神喝·坤：${player.name} 失去 1 点体力上限（上限 ${player.maxHp}）`);
        }
        player.shenHeState = SHEN_HE_STATES[(SHEN_HE_STATES.indexOf(st) + 1) % SHEN_HE_STATES.length];
        refreshUI();
    }

    // 神味：结束阶段，视为使用一张本回合进过弃牌堆的牌名
    function shenWeiEndPhase(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'shenWei')) return;
        const names = Object.keys(discardLogThisTurn.names || {});
        if (names.length === 0) { log('神味：本回合没有牌进过弃牌堆'); return; }
        const pick = () => new Promise(res => {
            if (!p.isHuman) { res(names.slice().sort((a, b) => aiCardValue({ name: b, type: 'trick' }) - aiCardValue({ name: a, type: 'trick' }))[0]); return; }
            requestHumanChoice('神味：视为使用一张本回合进过弃牌堆的牌名', names.map(n => ({ label: n, value: n }))).then(v => res(v || names[0]));
        });
        pick().then(nm => {
            if (!nm) return;
            log(`神味：${p.name} 视为使用【${nm}】`);
            const noTarget = !SHA_NAMES.includes(nm) && ['决斗', '火攻', '顺手牵羊', '过河拆桥', '借刀杀人'].indexOf(nm) === -1;
            if (noTarget) { resolveVirtualCard(p, p, nm); refreshUI(); return; }
            const t = shenPickOther(p);
            if (!t) return;
            if (SHA_NAMES.includes(nm)) {
                const vc = { name: nm, type: 'basic', suit: '♠', point: '7', color: 'black' };
                resolveSha(p, t, vc, true, nm === '火杀');
            } else resolveVirtualCard(p, t, nm);
            refreshUI();
        });
    }

    // 神夺：准备阶段拿当前回合角色两张牌，结束阶段还两张
    function shenDuoPrepare(p, cur) {
        if (!p || !p.isAlive || !hasSkill(p, 'shenDuo')) return;
        cur = cur || players[currentPlayerIndex];
        if (!cur || !cur.isAlive || cur.id === p.id || cur.hand.length === 0) return;
        const n = Math.min(2, cur.hand.length);
        for (let i = 0; i < n; i++) {
            let idx = 0;
            cur.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(cur.hand[idx])) idx = k; });
            const c = cur.hand.splice(idx, 1)[0];
            p.hand.push(c);
        }
        p.shenDuoFrom = cur.id;
        log(`神夺：${p.name} 获得 ${cur.name} 的 ${n} 张牌（结束阶段归还两张）`);
        refreshUI();
    }
    function shenDuoEndPhase(p) {
        if (!p || p.shenDuoFrom === null || p.shenDuoFrom === undefined) return;
        const to = players[p.shenDuoFrom];
        p.shenDuoFrom = null;
        if (!to || !to.isAlive) return;
        const n = Math.min(2, p.hand.length);
        if (n === 0) { log('神夺：没有手牌可以交还'); return; }
        const give = (cards) => {
            cards.slice(0, n).forEach(c => {
                const idx = p.hand.indexOf(c);
                if (idx !== -1) { p.hand.splice(idx, 1); to.hand.push(c); }
            });
            log(`神夺：${p.name} 交给 ${to.name} ${cards.length} 张牌`);
            refreshUI();
        };
        if (p.isHuman) {
            requestHumanMultiSelect(p, p.hand.slice(), n, `神夺：选择 ${n} 张手牌交给 ${to.name}`).then(sel => {
                const picked = (sel && sel.length === n) ? sel : p.hand.slice(0, n);
                give(picked);
            });
        } else {
            const pool = p.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b)).slice(0, n);
            give(pool);
        }
    }

    // 神杀：等上一张【杀】"彻底结算完"（含出闪流程）之后，再链式追加结算
    function shenShaChain(user, shaCard, target) {
        if (!user || !user.isAlive || !hasSkill(user, 'shenSha')) return;
        if (!shaCard || !target || !target.isAlive) return;
        if (shaCard._shenShaApplied) return;   // 同一张牌的追加结算只触发一次
        if (shenShaRunning) { log('神杀：上一轮追加结算尚未结束，本次不叠加'); return; }
        shaCard._shenShaApplied = true;
        const suitList = Object.keys(discardLogThisTurn.suits || {});
        const suitCount = suitList.length;
        const X = Math.max(1, 5 - suitCount);
        let count = 1;
        log(`神杀：本回合进弃牌堆的花色 [${suitList.join(' ') || '无'}] 共 ${suitCount} 种 → 上限结算 ${X} 次`);
        if (X <= 1) { log(`神杀：只结算 1 次`); return; }
        shenShaRunning = true;
        const finish = () => { shenShaRunning = false; };
        const again = () => {
            if (count >= X) { log(`神杀：结算结束（共 ${count} 次，上限 ${X} 次）`); finish(); return; }
            if (!user.isAlive || !target.isAlive) { log('神杀：角色已阵亡，停止追加'); finish(); return; }
            count++;
            log(`神杀：再结算一次（第 ${count}/${X} 次）`);
            // 用同一张牌继续结算；_shenShaApplied 已为 true，不会再次递归
            resolveSha(user, target, shaCard, true, shaCard.name === '火杀').then(() => {
                // 伤害本身还有 420ms 的特效延迟，等它落定再出下一刀
                setTimeout(again, DAMAGE_FX_MS + 400);
            });
        };
        setTimeout(again, DAMAGE_FX_MS + 500);
    }

    // 神杀（旧入口，保留但不再从 onCardUsed 调用）
    function shenShaAfter(p, shaCard, target) {
        if (!p || !p.isAlive || !hasSkill(p, 'shenSha') || !target || !target.isAlive) return;
        const suitCount = Object.keys(discardLogThisTurn.suits || {}).length;
        const X = Math.max(1, 5 - suitCount);
        let count = 1;
        const again = () => {
            if (count >= X || !p.isAlive || !target.isAlive) { log(`神杀：结算结束（共 ${count} 次，上限 ${X} 次）`); return; }
            count++;
            log(`神杀：再结算一次（第 ${count}/${X} 次）`);
            setTimeout(() => {
                if (!p.isAlive || !target.isAlive) { log('神杀：角色已阵亡，停止追加'); return; }
                resolveSha(p, target, shaCard, true, shaCard && shaCard.name === '火杀').then(() => { setTimeout(again, 300); });
            }, 300);
        };
        if (X <= 1) { log(`神杀：本回合进弃牌堆的花色数为 ${suitCount}，只结算 1 次`); return; }
        setTimeout(again, 600);
    }

    // 神摄：指定目标时比较体力上限
    function shenSheOnTargeted(user, target) {
        if (!user || !user.isAlive || !hasSkill(user, 'shenShe')) return;
        if (!target || !target.isAlive || target.id === user.id) return;
        if (target.maxHp < user.maxHp) {
            user.maxHp = Math.max(1, user.maxHp - 1);
            if (user.hp > user.maxHp) user.hp = user.maxHp;
            if (target.hand.length > 0) {
                let idx = 0;
                target.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(target.hand[idx])) idx = k; });
                const c = target.hand.splice(idx, 1)[0];
                user.hand.push(c);
                log(`神摄：${user.name} 获得 ${target.name} 的一张牌，并失去 1 点体力上限（${user.maxHp}）`);
            } else log(`神摄：${target.name} 没有手牌可夺`);
        } else {
            for (let i = 0; i < 2; i++) { const c = drawCard(); if (c) target.hand.push(c); }
            user.maxHp = (user.maxHp || 0) + 1;
            log(`神摄：${target.name} 摸两张牌，${user.name} 体力上限+1（${user.maxHp}）`);
        }
        refreshUI();
    }

    // 神旋：指定唯一目标后，若上一张牌的目标里有他的上家 → 1 点伤害
    function shenXuanOnTargeted(user, target) {
        if (!user || !user.isAlive || !hasSkill(user, 'shenXuan')) return;
        if (!target || !target.isAlive || target.id === user.id) return;
        const n = players.length;
        const shangJiaId = (target.id - 1 + n) % n;
        if (!lastCardTargetIds || lastCardTargetIds.indexOf(shangJiaId) === -1) return;
        log(`神旋：上一张牌的目标中包含 ${target.name} 的上家 → 对其造成 1 点伤害`);
        playShenXuanFx(target);                       // 神旋专属特效：白色粒子汇聚爆炸
        doDamage(target, 1, 'normal', user, true);    // 立即结算，不等受击特效延迟
        refreshUI();
    }

    // 神啼：体力变动时按 体力 mod 8 触发
    function shenTiCheck(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'shenTi')) return;
        const r = ((p.maxHp % 8) + 8) % 8;
        const val = r === 0 ? 8 : r;
        if (p.shenTiLast === val) return;
        p.shenTiLast = val;
        log(`神啼：${p.name} 当前体力上限 ${p.maxHp} → 余数 ${val}`);
        // 前七项的实际效果按 shenTiOrder 的顺序映射
        const eff = (val <= 7 && p.shenTiOrder && p.shenTiOrder[val - 1]) ? p.shenTiOrder[val - 1] : val;
        if (eff === 1) { p.shenTiZhanBonus = (p.shenTiZhanBonus || 0) + 1; log('神啼：下次神粘使用的牌结算次数+1'); }
        else if (eff === 2) { shenHeOnCardUsed(p, { suit: '♠' }); }
        else if (eff === 3) { shenWeiEndPhase(p); }
        else if (eff === 4) {
            const t = shenPickOther(p);
            if (t) { const cnt = t.hand.length; const moved = t.hand.splice(0, cnt); moved.forEach(c => p.hand.push(c)); for (let i = 0; i < cnt && p.hand.length > 0; i++) { const c = p.hand.shift(); t.hand.push(c); } log(`神啼：与 ${t.name} 交换了 ${cnt} 张牌`); }
        }
        else if (eff === 5) {
            const t = shenPickOther(p);
            if (t) { const vc = { name: '杀', type: 'basic', suit: '♠', point: '7', color: 'black', _whiteFx: true }; log(`神啼：视为对 ${t.name} 使用【杀】`); resolveSha(p, t, vc, true, false); }
        }
        else if (eff === 6) {
            players.forEach(x => { if (x.isAlive && x.id !== p.id && x.hand.length > 0) { let idx = 0; x.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(x.hand[idx])) idx = k; }); const c = x.hand.splice(idx, 1)[0]; p.hand.push(c); } });
            log('神啼：获得所有角色各一张牌');
        }
        else if (eff === 7) {
            const cur = players[currentPlayerIndex];
            if (cur) {
                const n = players.length;
                [(cur.id - 1 + n) % n, (cur.id + 1) % n].forEach(idx => {
                    const x = players[idx];
                    if (x && x.isAlive && x.id !== p.id) { log(`神啼：对 ${x.name} 造成 1 点伤害`); playShenXuanFx(x); doDamage(x, 1, 'normal', p, true); }
                });
            }
        }
        else {
            // 第 8 项：自选前七个选项的新顺序（选一个作为新的第 1 项，其余依次循环）
            if (!p.shenTiOrder) p.shenTiOrder = [1, 2, 3, 4, 5, 6, 7, 8];
            const pickOrder = () => new Promise(res => {
                if (!p.isHuman) { res(p.shenTiOrder[0]); return; }
                const cur = p.shenTiOrder.slice(0, 7);
                requestHumanNumber('神啼：选择作为"第 1 项"的编号（1~7），其余依次顺延', 1, 7).then(v => res(v || 1));
            });
            pickOrder().then(first => {
                const base = p.shenTiOrder.slice(0, 7);
                const startIdx = Math.max(0, base.indexOf(first));
                const rotated = [];
                for (let i = 0; i < 7; i++) rotated.push(base[(startIdx + i) % 7]);
                p.shenTiOrder = rotated.concat(p.shenTiOrder.slice(7));
                log(`神啼：前七项顺序调整为 ${p.shenTiOrder.slice(0, 7).join('→')}`);
            });
        }
        refreshUI();
    }

    let deckPile = [], discardPile = [], players = [];
    let currentPlayerIndex = 0, currentPhase = '准备阶段';
    let fengQiPrepareFired = false;   // 本回合的准备阶段是否已发动过【风起】（防止重复触发）
    let jinCuiPrepareFired = false;   // 本回合的准备阶段是否已结算过【尽瘁】（防止重复触发）
    let p409PrepareFired = false;     // 本回合的准备阶段是否已结算过【子衿/君途】
    let xianShenPrepareFired = false; // 本回合的准备阶段是否已结算过【献身】
    let longTengPrepareFired = false; // 本回合的准备阶段是否已结算过【龙腾】（含他人准备阶段）
    let fengTianPrepareFired = false; // 本回合的准备阶段是否已结算过【封天】
    let tuiBeiFired = false;          // 本回合的准备阶段是否已结算过【推碑】
    let turnCounter = 0;              // 回合计数（用于"只持续一回合"的判定）
    let discardLogThisTurn = { names: {}, suits: {} };   // 本回合进过弃牌堆的牌名/花色
    let shenShaRunning = false;       // 神杀追加结算进行中（防多链叠加）
    let lastCardTargetIds = [];       // 上一张牌的目标（神旋用）
    let pendingExtraTurnPlayer = null; // 待插入的额外回合（判行·乾）
    let lieSuppressNextDamage = false; // 搏烈：令下一处伤害无效
    let lieNegateDeclined = null;      // 搏烈：已拒绝过的牌名（避免同一张牌反复询问）
    let currentShanAttacker = null;    // 极剿：当前要求出【闪】的杀的使用者（用于"弃置使用者两张牌"）
    let zhanYueDamagePool = 0;         // 斩月：本【杀】造成的伤害总数（结算后摸牌）
    let dyingModalActive = false;      // 濒死弹窗优先级最高
    const pendingModalQueue = [];      // 濒死期间其他弹窗排队
    let gameStarted = false, selectedHandCard = null, selectedTargetPlayer = null;
    let selectedIronChainTargets = [];
    let discardSelectedCards = [];
    let chainedPlayers = new Set(), animationLock = false;
    let shaUsedThisTurn = false;
    let wineUsedThisTurn = false;
    let xinghunUsedThisTurn = false;
    let aiConfigs = [];
    let gameMode = 'pve';
    let mySeatOnline = null;      // 联机模式：我的座位号
    let lastSnapSig = null;       // 上次快照的内容签名（相同则不重渲染）
    let uiLocked = false;         // 联机：对方正在响应 → 锁住本地操作
    let deckCount = 0, discardCount = 0, onlineNeedDiscard = 0;
    let pvpGenerals = [];   // 人人对战：每位玩家选择的武将（按座位索引）
    let huanwuLock = false;
    let yaoYanFengCtx = null;         // 妖沈烬 AI 炎锋·决斗时双方故意输
    let roundCounter = 0;
    let extraTurnActive = false;
    let resumeAfterExtra = -1;
    let resumeAfterExtraPlayer = null;   // 恢复流程时"接下来该行动的角色"（存对象：座位交换后索引会变）
    let selectedEffectiveName = null;   // 当前选中赋牌将使用的牌名
    let feiHuaDone = false;
    let cuiZhuTriggeredThisTurn = new Map();   // playerId → 本回合是否已触发
    let flyQueue = [];
    function getDeckPosition() {
        const el = document.getElementById('deckCount');
        if (!el) return { x: window.innerWidth / 2, y: 50 };
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    function queueFly(type, player, cards) {
        if (!cards || cards.length === 0) return;
        flyQueue.push({ type, player, cards: cards.slice() });
    }

    // 文澜：记录最近使用的牌（乐曹植）
    function recordWenLanUse(player, card) {
        if (!player || !hasSkill(player, 'wenLan') || !player.isAlive) return;
        if (!player.recentUsed) player.recentUsed = [];
        player.recentUsed.push({ isFu: !!card.isFu, origName: card._origName || card.name, fuName: card.isFu ? card.fu : null });
        if (player.recentUsed.length >= 2) {
            const pair = player.recentUsed.splice(0, 2);
            gameSetTimeout(() => wenLanCheck(player, pair), 400);
        }
    }

    function shuffleArray(arr) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(io.rng() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }
    // ==========================================================================
    //  【io 接缝】联机改造第 1a 步：把"随机 / 日志 / 计时 / 询问玩家"四件事
    //  收口到一个可替换的注入点。单机版用下面的默认实现，行为与改造前完全一致；
    //  服务端/客户端接入时替换 io 的字段即可，规则代码不用再改。
    //    io.rng()                 → 随机数（联机换成种子随机，保证可复现）
    //    io.emit(event)           → 事件流（log / damage / cardUsed / judge ...）
    //    io.after(ms, fn)         → 计时（联机由服务端时钟驱动）
    //    io.ask(kind, payload)    → 询问玩家（联机改成发请求给客户端）
    //  说明：1a 阶段 io.ask 用 askOverride 钩子形式接入，不改变现有弹窗实现。
    // ==========================================================================
    const io = {
        rng: Math.random,
        emit(evt) {
            if (!evt) return;
            if (fastSimMode) return;   // 快速模拟：日志/动画/闪光都不渲染（事件仍由外层分发给监听者）
            if (evt.t === 'log') { writeLog(evt.text); return; }
            // 伤害特效：规则只负责 emit，表现层在这里播（联机时这段搬到客户端）
            if (evt.t === 'damage') {
                if (evt.silent) return;              // 调用方自己播过了（神旋等自带特效）
                const target = players[evt.seat];
                if (!target) return;
                if (evt.fx === 'white') playShenXuanFx(target);
                else playDamageFx(target, evt.damageType);
            }
            if (evt.t === 'skillFlash') { playSkillFlash(evt.seat, evt.label); return; }
        },
        // 计时：默认走"暂停感知"的本地队列；联机改成服务端时钟
        after(ms, fn) { return gameSetTimeoutLocal(fn, ms); },
        // 不感知暂停的计时：用于"规则必须按时结算"的场合（例如伤害落地），
        // 否则一旦有弹窗/询问挂着，伤害会被无限推迟。
        afterRaw(ms, fn) { const epoch = gameEpoch; return setTimeout(() => { if (epoch !== gameEpoch) return; fn(); }, ms); },
        pause() { pauseGame(); },
        resume() { resumeGame(); },
        askOverride: null,
        // 统一询问入口：单机默认转调本地弹窗实现；联机时整体替换成"发 request 等 answer"
        ask(kind, payload) {
            if (io.askOverride) return io.askOverride(kind, payload);
            payload = payload || {};
            switch (kind) {
                case 'choice': return requestHumanChoice(payload.title, payload.options);
                case 'number': return requestHumanNumber(payload.title, payload.min, payload.max);
                case 'multiSelect': return requestHumanMultiSelect(payload.player, payload.options, payload.count, payload.reason);
                case 'show': return requestHumanShow(payload.player, payload.reason);
                case 'response': return requestHumanResponse(payload.player, payload.names, payload.reason, payload.isWuxie);
                case 'dying': return requestHumanDying(payload.player);
                default: return Promise.reject(new Error('未知 ask kind: ' + kind));
            }
        }
    };

    // 日志的默认落点（保留原有 DOM 行为与 400 条上限）
    function writeLog(msg) {
        if (fastSimMode) return;
        const logDiv = document.getElementById('logArea');
        if (!logDiv) return;
        var d = document.createElement('div');
        d.textContent = '• ' + msg;
        logDiv.appendChild(d);
        // 只保留最近 400 条，避免长时间运行 DOM 无限增长（调试区关闭时尤其重要）
        while (logDiv.childElementCount > 400) logDiv.removeChild(logDiv.firstChild);
        logDiv.scrollTop = logDiv.scrollHeight;
    }

    function log(msg) {
        io.emit({ t: 'log', text: msg });
        try {
            const sf = parseSkillFlash(msg);
            if (sf) flashSkill(players[sf.seat], sf.label);
        } catch (e) {}
    }
    // 联机：内容没变时的轻量刷新（只更新按钮状态，不重建手牌/玩家 DOM）
    function refreshActionButtonsOnly() {
        try { updateActionButtons(); } catch (e) {}
    }

    function updateDeckCount() {
        const el = document.getElementById('deckCount');
        if (!el) return;
        el.textContent = `牌堆: ${ONLINE ? deckCount : deckPile.length}`;
    }
    function getPlayerCardPosition(player) { const cardEl = document.querySelector(`[data-player-index="${player.id}"]`); if (!cardEl) return null; const rect = cardEl.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; }
    
    function showProjectile(sourcePlayer, targetPlayer, cardName) {
        const sourcePos = getPlayerCardPosition(sourcePlayer); const targetPos = getPlayerCardPosition(targetPlayer);
        if (!sourcePos || !targetPos) return;
        const projectile = document.createElement('div'); projectile.className = 'card-projection';
        projectile.style.left = sourcePos.x - 25 + 'px'; projectile.style.top = sourcePos.y - 35 + 'px'; projectile.textContent = cardName;
        document.body.appendChild(projectile);
        requestAnimationFrame(() => { projectile.style.left = targetPos.x - 25 + 'px'; projectile.style.top = targetPos.y - 35 + 'px'; projectile.style.opacity = '0.7'; projectile.style.transform = 'scale(0.8)'; });
        setTimeout(() => projectile.remove(), 500);
    }
    // ================== 卡牌飞行动画（牌堆 ⇄ 角色） ==================
    const FLY_DURATION = 420;   // 单张飞行时长(ms)，与 CSS transition 保持一致
    const FLY_STAGGER = 70;     // 多张牌依次起飞间隔(ms)

    // 在角色卡上闪一圈光：gain-flash（摸到牌）/ lose-flash（失去牌）
    function flashPlayerCard(player, cls) {
        if (!player) return;
        const el = document.querySelector(`[data-player-index="${player.id}"]`);
        if (!el) return;
        el.classList.add(cls);
        setTimeout(() => el.classList.remove(cls), 560);
    }

    // ================== 武将牌技能/装备闪光 ==================
    // 技能或装备效果发动时：武将牌闪一圈金光，并在牌上浮出技能/装备名。
    let _lastSkillFlash = { seat: -1, label: '', at: 0 };
    function flashSkill(player, name) {
        if (!player || !name) return;
        const now = Date.now();
        if (_lastSkillFlash.seat === player.id && _lastSkillFlash.label === name && now - _lastSkillFlash.at < 250) return;
        _lastSkillFlash = { seat: player.id, label: name, at: now };
        io.emit({ t: 'skillFlash', seat: player.id, label: name });
    }
    function playSkillFlash(seat, label) {
        if (typeof document === 'undefined') return;
        const until = Date.now() + 1500;
        const apply = () => {
            const el = document.querySelector(`[data-player-index="${seat}"]`);
            if (!el) return;
            if (!el.classList.contains('skill-flash')) {
                el.classList.remove('skill-flash');
                void el.offsetWidth;
                el.classList.add('skill-flash');
            }
            if (!el.querySelector('.skill-flash-label')) {
                const tag = document.createElement('div');
                tag.className = 'skill-flash-label';
                tag.textContent = label || '';
                el.appendChild(tag);
            }
        };
        // 延迟一拍：让同步的 refreshUI() 先把武将牌重建完，避免闪光被刚加的 DOM 冲掉；
        // 之后在看到时限内反复补挂，防止中途的 refreshUI 重建把闪光/文字冲掉。
        setTimeout(() => {
            apply();
            const iv = setInterval(() => {
                if (Date.now() > until) {
                    clearInterval(iv);
                    const el = document.querySelector(`[data-player-index="${seat}"]`);
                    if (el) {
                        el.classList.remove('skill-flash');
                        const old = el.querySelector('.skill-flash-label');
                        if (old) old.remove();
                    }
                    return;
                }
                apply();
            }, 120);
        }, 120);
    }
    // 从日志文本里识别「X 发动【技能】/X 发动装备…」并触发闪光
    function parseSkillFlash(msg) {
        if (!msg || msg.indexOf('发动') === -1) return null;
        if (msg.indexOf('没有发动') !== -1 || msg.indexOf('可发动') !== -1 || msg.indexOf('是否发动') !== -1 || msg.indexOf('已发动') !== -1) return null;
        let who = null;
        if (msg.indexOf('你发动') === 0) {
            who = players.find(p => p.isHuman) || players[currentPlayerIndex];
        } else {
            let best = -1;
            players.forEach(p => {
                if (!p || !p.name) return;
                const i = msg.indexOf(p.name);
                if (i !== -1 && (best === -1 || i < best)) { best = i; who = p; }
            });
        }
        if (!who) return null;
        const idx = msg.indexOf('发动');
        const rest = msg.slice(idx + 2).trim();
        let name = '';
        const m = rest.match(/^【(.+?)】/);
        if (m) name = m[1];
        else {
            const m2 = rest.match(/^([\u4e00-\u9fa5A-Za-z0-9·]+)/);
            if (m2) name = m2[1];
        }
        if (!name) return null;
        name = name.replace(/(追杀|判定|成功|失败|生效|效果|发动|过)$/g, '');
        if (!name || name.length < 2) return null;
        return { seat: who.id, label: name };
    }

    function makeFlyCardEl(card, fromPos) {
        const el = document.createElement('div');
        el.className = 'fly-card';
        const suit = (card && card.suit) || '';
        if (suit === '♥' || suit === '♦' || (card && card.color === 'red')) el.classList.add('fly-red');
        el.innerHTML = `<span class="fly-suit">${suit || '牌'}</span>`
            + `<span class="fly-name">${(card && card.name) || ''}</span>`
            + `<span class="fly-point">${(card && card.point) || ''}</span>`;
        el.style.left = (fromPos.x - 27) + 'px';
        el.style.top = (fromPos.y - 37) + 'px';
        el.style.opacity = '0';
        el.style.transform = 'scale(0.72) rotate(-14deg)';
        document.body.appendChild(el);
        return el;
    }

    // 让一组牌从 fromPos 飞到 toPos（多张依次起飞）
    function runCardFly(cards, fromPos, toPos) {
        if (!cards || cards.length === 0 || !fromPos || !toPos) return;
        if (Math.abs(fromPos.x - toPos.x) < 2 && Math.abs(fromPos.y - toPos.y) < 2) return;
        cards.forEach((card, i) => {
            const t = i * FLY_STAGGER;
            const el = makeFlyCardEl(card, fromPos);
            setTimeout(() => {
                el.style.opacity = '1';
                el.style.transform = 'scale(1) rotate(0deg)';
            }, t + 16);
            setTimeout(() => {
                el.style.left = (toPos.x - 27) + 'px';
                el.style.top = (toPos.y - 37) + 'px';
                el.style.transform = 'scale(0.55) rotate(12deg)';
                el.style.opacity = '0';
            }, t + 90);
            setTimeout(() => el.remove(), t + 90 + FLY_DURATION + 100);
        });
    }

    // 若该玩家的手牌正显示在下方手牌区，返回手牌区中心点（获得牌时飞向手上）
    function getShownHandPosition(player) {
        if (!player) return null;
        let shown = null;
        if (gameMode === 'pvp' || gameMode === 'ai') shown = players[currentPlayerIndex];
        else shown = players.find(pp => pp.isHuman);
        if (!shown || shown.id !== player.id) return null;
        const el = document.querySelector('#handAreasWrapper .hand-area');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }

    // 摸牌：牌堆 → 手牌区（或角色卡）
    function flyCardsToPlayer(player, cards) {
        return new Promise((resolve) => {
            if (!player || !cards || cards.length === 0) { resolve(); return; }
            let retry = 4;
            const attempt = () => {
                const toPos = getShownHandPosition(player) || getPlayerCardPosition(player);
                if (!toPos && retry > 0) { retry--; setTimeout(attempt, 80); return; }
                if (toPos) { runCardFly(cards, getDeckPosition(), toPos); flashPlayerCard(player, 'gain-flash'); }
                setTimeout(resolve, 60);
            };
            attempt();
        });
    }

    // 弃牌：角色 → 牌堆
    function flyCardsToDeck(player, cards) {
        return new Promise((resolve) => {
            if (!cards || cards.length === 0) { resolve(); return; }
            let retry = 3;
            const attempt = () => {
                const fromPos = player ? getPlayerCardPosition(player) : null;
                if (player && !fromPos && retry > 0) { retry--; setTimeout(attempt, 80); return; }
                if (fromPos) { runCardFly(cards, fromPos, getDeckPosition()); flashPlayerCard(player, 'lose-flash'); }
                setTimeout(resolve, 60);
            };
            attempt();
        });
    }

    // ============ 牌区自动挂接：牌进/出时自动播放特效 ============
    let suppressPileFly = 0;   // >0 时抑制自动动画（批量动画自己会播）

    // 同一瞬间的多张牌合并成一次批量飞行，避免完全重叠成一张
    const pendingFlyBatches = [];
    let flyFlushScheduled = false;
    function scheduleFly(player, card, toDeck) {
        if (!player || !card) return;
        let bucket = pendingFlyBatches.find(b => b.player === player && b.toDeck === toDeck);
        if (!bucket) { bucket = { player: player, cards: [], toDeck: toDeck }; pendingFlyBatches.push(bucket); }
        bucket.cards.push(card);
        if (flyFlushScheduled) return;
        flyFlushScheduled = true;
        setTimeout(flushFlyBatches, 0);
    }
    function flushFlyBatches() {
        flyFlushScheduled = false;
        const batches = pendingFlyBatches.slice();
        pendingFlyBatches.length = 0;
        batches.forEach(b => {
            if (b.toDeck) flyCardsToDeck(b.player, b.cards);
            else flyCardsToPlayer(b.player, b.cards);
        });
    }

    // 移除实例上的 push 覆写，回退到原生 Array.prototype.push
    function stripPileHook(arr) {
        if (!arr) return arr;
        try { delete arr.push; delete arr.__flyHooked; } catch (e) { /* ignore */ }
        return arr;
    }

    // 给数组挂一个 push 回调（不影响元素与顺序）
    function hookPile(arr, onPush) {
        if (!arr || arr.__flyHooked) return arr;
        arr.__flyHooked = true;
        const rawPush = arr.push.bind(arr);
        arr.push = function () {
            const items = Array.prototype.slice.call(arguments);
            const result = rawPush.apply(arr, items);
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (it && typeof it === 'object') { try { onPush(it); } catch (e) { /* ignore */ } }
            }
            return result;
        };
        return arr;
    }

    // 手牌区获得牌：记录持有者；若是刚从牌堆摸来的 → 播放 牌堆 → 角色
    function hookHand(owner) {
        if (!owner) return owner;
        return hookPile(owner.hand, (card) => {
            card._owner = owner;
            // 權空用：记录本回合曾经进过手牌的牌
            if (owner.everInHand && owner.everInHand.indexOf(card) === -1) owner.everInHand.push(card);
            if (owner.gainedNames) owner.gainedNames.push(card.name);   // 權空用：本回合获得过的牌名
            if (card._fromDeck) {
                card._fromDeck = false;
                if (suppressPileFly === 0) scheduleFly(owner, card, false);
            }
        });
    }

    // 判定区获得牌：记录持有者（这样它进弃牌堆时动画起点才正确）
    function hookJudgeArea(owner) {
        if (!owner) return owner;
        return hookPile(owner.judgeArea, (card) => { card._owner = owner; });
    }

    // 弃牌堆获得牌：该牌从它的持有者飞向牌堆
    function hookDiscardPile(pile) {
        return hookPile(pile, (card) => {
            // 【智哲】复制牌因使用/打出进入弃牌堆 → 收回主人手牌（本回合不能再使用/打出）
            if (card._zhiZheCopy && typeof card._zhiZheOwner === 'number') {
                const i = pile.indexOf(card);
                if (i !== -1) pile.splice(i, 1);
                const owner = players[card._zhiZheOwner];
                if (owner) {
                    card._zhiZheLocked = true;
                    owner.hand.push(card);
                    log(`智哲：复制牌【${card.name}】收回 ${owner.name} 的手牌（本回合不能再用）`);
                    refreshUI();
                }
                return;
            }
            const owner = card._owner;
            card._owner = null;
            if (owner && suppressPileFly === 0) scheduleFly(owner, card, true);
        });
    }
    // 摸 count 张牌给 player，带飞行动画（批量动画，故抑制逐张自动动画）
    function drawCardsFor(player, count) {
        return new Promise((resolve) => {
            const cards = [];
            suppressPileFly++;
            try {
                for (let i = 0; i < count; i++) { const c = drawCard(); if (c) { player.hand.push(c); cards.push(c); } }
            } finally { suppressPileFly = Math.max(0, suppressPileFly - 1); }
            flyCardsToPlayer(player, cards).then(() => resolve(cards));
        });
    }
    // 弃置 cards（从 player 手牌移除，进弃牌堆），带飞行动画（批量动画，故抑制逐张自动动画）
    function discardCardsAnimated(player, cards, isUseOrPlay) {
        return new Promise((resolve) => {
            suppressPileFly++;
            try {
                cards.forEach(c => {
                    const idx = player.hand.indexOf(c);
                    if (idx !== -1) { player.hand.splice(idx, 1); discardPile.push(c); recordDiscard(player, c); if (!isUseOrPlay) { onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); } }
                });
            } finally { suppressPileFly = Math.max(0, suppressPileFly - 1); }
            flyCardsToDeck(player, cards).then(() => resolve());
        });
    }

    
    function showParticles(targetPlayer, damageType) {
        const targetPos = getPlayerCardPosition(targetPlayer); if (!targetPos) return;
        const container = document.createElement('div'); container.className = 'particle-container';
        container.style.left = targetPos.x + 'px'; container.style.top = targetPos.y + 'px'; document.body.appendChild(container);
        const colors = { 'fire': ['#ff4444','#ff6666','#ff8888','#ffaa00','#ff2200'], 'thunder': ['#333333','#555555','#777777','#999999','#222222'], 'normal': ['#ffdd00','#ffcc00','#ffbb00','#ffaa00','#ffd700'] };
        const pc = colors[damageType] || colors.normal;
        for (let i = 0; i < 20; i++) { const p = document.createElement('div'); p.className = 'particle'; const angle = Math.random() * Math.PI * 2; const dist = 30 + Math.random() * 60; p.style.setProperty('--tx', Math.cos(angle) * dist + 'px'); p.style.setProperty('--ty', Math.sin(angle) * dist + 'px'); p.style.backgroundColor = pc[Math.floor(Math.random() * pc.length)]; p.style.left = '0px'; p.style.top = '0px'; container.appendChild(p); }
        const cardEl = document.querySelector(`[data-player-index="${targetPlayer.id}"]`);
        if (cardEl) { cardEl.classList.add('damaged'); setTimeout(() => cardEl.classList.remove('damaged'), 500); }
        setTimeout(() => container.remove(), 800);
    }

    // ===== 高伤害称号特效（3 点 / 4 点及以上） =====
    // 全屏白闪
    function flashScreen() {
        document.querySelectorAll('.screen-flash').forEach(el => el.remove());
        const el = document.createElement('div');
        el.className = 'screen-flash';
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 700);
    }

    // 居中大字称号（同时只保留一个，避免叠字）
    function showDamageTitle(text, isWuShuang) {
        document.querySelectorAll('.damage-title').forEach(el => el.remove());
        const el = document.createElement('div');
        el.className = 'damage-title' + (isWuShuang ? ' wushuang' : '');
        el.textContent = text;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 1700);
    }

    // 爆炸粒子（带冲击环）
    function showBurstParticles(targetPlayer) {
        const pos = getPlayerCardPosition(targetPlayer) || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        showBurstParticlesAt(pos);
    }

    // 在指定屏幕坐标播放"癫狂屠戮"同款爆炸粒子
    function showBurstParticlesAt(pos, colorsOverride) {
        if (!pos) return;
        const container = document.createElement('div');
        container.className = 'burst-particles';
        container.style.left = pos.x + 'px';
        container.style.top = pos.y + 'px';
        document.body.appendChild(container);
        const colors = colorsOverride || ['#fff1a8', '#ffd23f', '#ff9f1a', '#ff4d1a', '#ff1a1a'];
        for (let i = 0; i < 34; i++) {
            const p = document.createElement('div');
            p.className = 'burst-particle';
            const size = 5 + Math.random() * 13;
            const angle = io.rng() * Math.PI * 2;
            const dist = 60 + Math.random() * 150;
            p.style.width = size + 'px';
            p.style.height = size + 'px';
            p.style.background = colors[Math.floor(Math.random() * colors.length)];
            p.style.boxShadow = '0 0 10px ' + colors[Math.floor(Math.random() * colors.length)];
            p.style.setProperty('--bx', Math.cos(angle) * dist + 'px');
            p.style.setProperty('--by', Math.sin(angle) * dist + 'px');
            p.style.animationDelay = (Math.random() * 0.12) + 's';
            container.appendChild(p);
        }
        const ring = document.createElement('div');
        ring.className = 'burst-ring';
        container.appendChild(ring);
        setTimeout(() => container.remove(), 1300);
    }

    // 按本次伤害点数播放称号特效：3 点 → 癫狂屠戮；4 点及以上 → 闪白 + 无双·万军取首
    function showDamageTitleEffect(targetPlayer, amount) {
        if (!amount) return;
        if (amount >= 4) {
            flashScreen();
            setTimeout(() => showDamageTitle('无双 · 万军取首', true), 140);
        } else if (amount === 3) {
            showBurstParticles(targetPlayer);
            showDamageTitle('癫狂屠戮', false);
        }
    }
    
    function getDistance(fromPlayer, toPlayer) {
        // 英霸：对有「平定」标记的角色使用牌无距离限制
        if (fromPlayer && hasSkill(fromPlayer, 'yingBa') && pingDingCountOf(toPlayer) > 0) return 0;
        const n = players.length;
        let forwardDist = Math.abs(toPlayer.id - fromPlayer.id);
        let backwardDist = n - forwardDist;
        let distance = Math.min(forwardDist, backwardDist);
        if (fromPlayer.equipment.jian1) distance = Math.max(0, distance - 1);
        if (toPlayer.equipment.jia1) distance += 1;
        // 征拜：受到征拜伤害的角色本回合与戴维计算距离+1（可叠加，双向）
        if (toPlayer.zhengBaiDistFrom === fromPlayer.id && toPlayer.zhengBaiDistTurn === turnCounter) distance += (toPlayer.zhengBaiDistCount || 1);
        if (fromPlayer.zhengBaiDistFrom === toPlayer.id && fromPlayer.zhengBaiDistTurn === turnCounter) distance += (fromPlayer.zhengBaiDistCount || 1);
        return distance;
    }
    
    function getAttackRange(player) {
        let range = 1;
        // 涛进：未装备武器时视为装备「寒冰剑」（攻击距离 2）
        let weaponName = player.equipment.weapon ? player.equipment.weapon.name : null;
        if (!weaponName && hasSkill(player, 'taoJin')) weaponName = '寒冰剑';
        if (weaponName === '翠竹剑') range = 9;
        else if (weaponName === '诸葛连弩') range = 1;
        else if (['青釭剑','雌雄双股剑','寒冰剑','古锭刀'].includes(weaponName)) range = 2;
        else if (['青龙偃月刀','丈八蛇矛','贯石斧'].includes(weaponName)) range = 3;
        else if (['方天画戟','朱雀羽扇'].includes(weaponName)) range = 4;
        else if (weaponName === '麒麟弓') range = 5;
        range += (player.attackRangeBonus || 0);
        return range;
    }

    // 【技能·鸾锁】准备阶段记录手牌快照（虚拟铁索的判定依据）
    function luanSuoSnapshot(player) {
        if (!hasSkill(player, 'luanSuo')) return;
        player.prepareHandCards = [...player.hand];
        log(`${player.name} 鸾锁发动，记录手牌`);
    }
    function findLuanFeng() { return findSkillHolder('luanSuo'); }
    function isLuanFengTurn() { const luanfeng = findLuanFeng(); return !!(luanfeng && currentPlayerIndex === luanfeng.id && gameStarted); }
    function isCardVirtualIronChain(owner, card) {
        const luanfeng = findLuanFeng();
        if (!luanfeng) return false;
        if (currentPlayerIndex !== luanfeng.id) return false;
        if (!card || !card.suit) return false;
        if (luanfeng.discardSuitRecord.includes(card.suit)) return false;
        if (owner.id === luanfeng.id) { if (!luanfeng.prepareHandCards || !luanfeng.prepareHandCards.includes(card)) return false; }
        return true;
    }
    function canUseAsOriginal(owner, card) {
        if (card && card._zhiZheLocked) return false;   // 智哲：复制牌收回后本回合不能再使用/打出
        // 格定：本回合展示过牌 → 手牌里的**非红桃**牌只能当作展示的牌使用（类似鸾锁）
        if (owner && owner.geDingName && card && card.suit && card.suit !== '♥' && card.name !== owner.geDingName) {
            return false;
        }
        // 白莲：你的【杀】只能当作【无中生有】或【桃】使用，不能按原牌使用
        if (owner && hasSkill(owner, 'baiLian') && card && SHA_NAMES.includes(card.name)) {
            return false;
        }
        // 据陲：本回合被禁止使用的牌类别
        if (owner && card && owner.forbidTypes && owner.forbidTypes.indexOf(card.type) !== -1) return false;
        return !isCardVirtualIronChain(owner, card);
    }

    function findLeBai() { return findSkillHolder('kuangCi'); }
    function hasMagneticCard(p) {
        if (p.hand.some(c => c.magnetic)) return true;
        for (const slot of EQUIP_SLOTS) { if (p.equipment[slot] && p.equipment[slot].magnetic) return true; }
        return false;
    }
    function countNonMagneticHand(p) { return p.hand.filter(c => !c.magnetic).length; }
    // 手牌上限：磁牌、赋牌、征拜禁点牌不计入
    // 传说黄月英：灵心 / 机巧
    function lingXinShaOnly(player) {
        return !!(player && player.hand && player.hand.some(c => SHA_NAMES.includes(c.name) && c._lingXinBasic && canUseAsOriginal(player, c)));
    }
    function lingXinWineOnly(player) {
        return !!(player && player.hand && player.hand.some(c => c.name === '酒' && c._lingXinBasic && canUseAsOriginal(player, c)));
    }
    function aiPickShaIndex(player) {
        if (shaUsedThisTurn) {
            const fi = player.hand.findIndex(c => SHA_NAMES.includes(c.name) && c._lingXinBasic && canUseAsOriginal(player, c));
            if (fi !== -1) return fi;
        }
        return player.hand.findIndex(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
    }
    function jiQiaoDrawTricks(player) {
        const TRICKS = ['无中生有', '过河拆桥', '顺手牵羊', '决斗', '火攻', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义', '借刀杀人', '铁索连环', '无懈可击'];
        const got = [];
        TRICKS.forEach(nm => {
            const idx = deckPile.findIndex(c => c.name === nm && c.type === 'trick');
            if (idx !== -1) { const c = deckPile.splice(idx, 1)[0]; player.hand.push(c); got.push(nm); }
        });
        if (got.length > 0) log(`机巧：${player.name} 从牌堆中获得 ${got.length} 张牌名不同的普通锦囊牌（${got.join('、')}）`);
    }
    function lingXinOnCardUsed(player, usedCard) {
        if (!player || !player.isAlive || !hasSkill(player, 'lingXin')) return;
        if (!usedCard || usedCard.type !== 'trick') return;
        const doIt = () => {
            const c1 = drawCard(); if (c1) player.hand.push(c1);
            let got = null;
            const basics = deckPile.filter(c => c.type === 'basic');
            if (basics.length > 0) {
                const pick = basics[Math.floor(io.rng() * basics.length)];
                const idx = deckPile.indexOf(pick);
                if (idx !== -1) { got = deckPile.splice(idx, 1)[0]; got._lingXinBasic = true; player.hand.push(got); }
            }
            if (got) log(`灵心：${player.name} 摸一张牌，并从牌堆随机获得基本牌【${got.name}】`);
            else log(`灵心：${player.name} 摸一张牌`);
            refreshUI();
        };
        if (player.isHuman) {
            requestHumanChoice('灵心：是否发动？（摸一张牌并从牌堆随机获得一张基本牌）', [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(yes => { if (yes) doIt(); });
        } else { doIt(); }
    }
    function countHandForLimit(p) {
        return p.hand.filter(c => !c.magnetic && !c.isFu && !c._zhiZheCopy && !c.noHandLimit && !c._lingXinBasic
            && !(p.zhengBaiBanPoints && p.zhengBaiBanPoints.length && p.zhengBaiBanPoints.indexOf(c.point) !== -1)).length;
    }
    function getHandLimit(p) {
        let limit;
        // 冯河：手牌上限等于体力上限
        if (hasSkill(p, 'fengHe')) {
            limit = p.maxHp;
        } else {
            limit = p.hp;
            if (hasSkill(p, 'zhuLimit')) {
                let zhuCount = 0;
                players.forEach(pl => { zhuCount += pl.judgeArea.filter(c => c.isZhu).length; });
                limit += zhuCount;
            }
            if (p.junTuBonus) limit += 2;   // 君途：发动当回合立即 手牌上限+2
        }
        // 涛进选项 3：下回合手牌上限 -X
        if (p.handLimitPenaltyThisTurn) limit -= p.handLimitPenaltyThisTurn;
        return Math.max(0, limit);
    }

    function onMagneticCardLeaveHand(owner, card) {
        if (!card || !card.magnetic) return;
        const leBai = findLeBai();
        if (!leBai) return;
        if (owner.id === leBai.id) {
            const c = drawCard(); if (c) owner.hand.push(c);
            log(`狂磁：磁牌【${card.name}】离开 ${owner.name} 手牌区，${owner.name} 摸一张牌`);
        } else {
            log(`狂磁：磁牌【${card.name}】离开 ${owner.name} 手牌区`);
            doDamage(owner, 1, 'thunder', leBai);
        }
    }

    // 赋牌离开手牌区：清除赋标记
    function onCardLeaveHand(owner, card) {
        if (card && card.isFu) {
            card._wasFu = true;
            card._lastFu = card.fu;
            card._lastOrig = card._origName || card.name;
            card.isFu = false;
            card.fu = null;
        }
    }

    function hasWeapon(p, name) {
        if (p.equipment.weapon && p.equipment.weapon.name === name) return true;
        // 涛进：未装备实体武器时视为装备「寒冰剑」
        if (name === '寒冰剑' && hasSkill(p, 'taoJin') && !p.equipment.weapon) return true;
        return false;
    }
    function hasArmor(p, name) { return p.equipment.armor && p.equipment.armor.name === name; }
    function isQingGang(attacker) { return hasWeapon(attacker, '青釭剑'); }
    function isBlackSha(card) { return card && card.color === 'black'; }
    function isNormalSha(card) { return card && card.name === '杀'; }

    function getAllEquipCards(p) {
        const list = [];
        EQUIP_SLOTS.forEach(slot => { if (p.equipment[slot]) list.push({ slot, card: p.equipment[slot] }); });
        return list;
    }
    function removeEquip(p, slot) {
        const old = p.equipment[slot];
        if (!old) return null;
        if (old.name === '翠竹剑') return null; 
        p.equipment[slot] = null;
        if (old.name === '白银狮子') { p.hp = Math.min(p.maxHp, p.hp + 1); log(`${p.name} 失去白银狮子，回复1点体力`); }
        return old;
    }
    
    function refreshUI() {
        // 体力上限被锁定的角色（如神庞统的鹍浴：永远为 1）在这里统一兜底
        players.forEach(p => {
            if (p && p.maxHpLock !== null && p.maxHpLock !== undefined && p.maxHpLock !== false) {
                if (p.maxHp !== p.maxHpLock) p.maxHp = p.maxHpLock;
                if (p.hp > p.maxHpLock) p.hp = p.maxHpLock;
            }
            // 全局规则：体力值不能超过体力上限（超过时调整为体力上限）
            if (p && p.hp > p.maxHp) p.hp = p.maxHp;
        });
        // 快速模拟：跳过全部渲染（逻辑兜底仍在上面做完）
        if (!fastSimMode) {
            renderPlayers(); renderSelfHand(); renderPhase(); updateActionButtons(); updateTargetHint(); updateDeckCount();
            renderDiscardSuitPanel();
        }
        // 神啼：体力变动检查（内部有去重，不会重复触发）
        players.forEach(p => { if (p && p.isAlive && hasSkill(p, 'shenTi')) shenTiCheck(p); });
        // 老靳：揽士（手牌数低于记录）+ 死猎（检测体力上限变化）
        if (typeof laoJinRefresh === 'function') laoJinRefresh();
    }

    // 左侧实时显示"本回合进入弃牌堆的花色"
    function renderDiscardSuitPanel() {
        let el = document.getElementById('discardSuitPanel');
        if (!el) {
            el = document.createElement('div');
            el.id = 'discardSuitPanel';
            el.className = 'discard-suit-panel';
            document.body.appendChild(el);
        }
        if (!gameStarted) { el.style.display = 'none'; return; }
        el.style.display = 'block';
        const suits = ['♠', '♥', '♣', '♦'];
        const got = discardLogThisTurn.suits || {};
        const cnt = Object.keys(got).length;
        const names = Object.keys(discardLogThisTurn.names || {});
        el.innerHTML = `<div class="dsp-title">本回合弃牌堆</div>
            <div class="dsp-suits">${suits.map(s => `<span class="dsp-suit ${got[s] ? 'dsp-on' : ''}">${s}</span>`).join('')}</div>
            <div class="dsp-info">已进 ${cnt} 种花色<br>神杀上限 ${Math.max(1, 5 - cnt)} 次<br>牌名 ${names.length} 种</div>`;
    }
    function renderPhase() { const el = document.getElementById('phaseDisplay'); if (el && players.length > 0 && players[currentPlayerIndex]) el.textContent = currentPhase + ' - ' + players[currentPlayerIndex].name; }
    function updateTargetHint() {
        const hint = document.getElementById('targetHint'); if (!hint) return;
        const cur = players[currentPlayerIndex];
        if (cur && cur.isHuman && currentPhase === '出牌阶段' && selectedHandCard) {
            const effName = selectedEffectiveName || selectedHandCard.name;
            if (effName === '铁索连环' || isVirtualCard(cur, selectedHandCard)) hint.textContent = `请选择铁索连环目标（已选 ${selectedIronChainTargets.length}/2）`;
            else if (effName === '闪电') hint.textContent = '闪电对自己使用';
            else if (effName === '借刀杀人') hint.textContent = '请选择有武器的角色';
            else hint.textContent = '';
        } else if (cur && cur.isHuman && currentPhase === '弃牌阶段') {
            const need = Math.max(0, countNonMagneticHand(cur) - getHandLimit(cur));
            hint.textContent = `请选择 ${need} 张牌弃置（已选 ${discardSelectedCards.length}/${need}，磁牌/赋牌不计入手牌上限且不可弃）`;
        } else hint.textContent = '';
    }
    
    function updateActionButtons() {
        // 主动技能栏：只显示当前回合武将拥有的主动技能；通用操作按钮不受影响
        // 左下武将牌：单人模式固定显示玩家主角色，联机模式跟随当前回合
        const _curOwner = (gameMode === 'pvp' || gameMode === 'ai')
            ? players[currentPlayerIndex]
            : players.find(pp => pp.isHuman);
        const _skillBtnMap = {
            btnXingHun: 'xingHun', btnZhiZhe: 'zhiZhe', btnBoLie2: 'boLie', btnJiJiao: 'jiJiao',
            btnXiaoYao: 'xiaoYao', btnGeDing: 'geDing', btnRanLie: 'ranLie', btnYanFeng: 'yanFeng',
            btnJueYan: 'jueYan', btnDuoWei: 'duoWei', btnChuiFeng: 'chuiFeng',
            btnYingBa: 'yingBa', btnHuiShi: 'huiShi', btnHuiShi2: 'huiShi2', btnZuoXing: 'zuoXing',
            btnZhengBai: 'zhengBai', btnTaoJin: 'taoJin', btnYaoWu: 'yaoWu'
        };
        Object.keys(_skillBtnMap).forEach(id => {
            const b = document.getElementById(id);
            if (b) b.style.display = (_curOwner && hasSkill(_curOwner, _skillBtnMap[id])) ? '' : 'none';
        });
        const _zbBtn = document.getElementById('btnZhangBa');
        if (_zbBtn) _zbBtn.style.display = (_curOwner && hasWeapon(_curOwner, '丈八蛇矛')) ? '' : 'none';
        // 联机：对方正在响应 → 全部禁用（提示由 client/online.js 的横幅负责）
        if (uiLocked) {
            ['btnUse', 'btnPlayEquip', 'btnDiscard', 'btnCancel', 'btnZhangBa', 'btnXingHun',
             'btnZhiZhe', 'btnBoLie2', 'btnJiJiao', 'btnDuoWei', 'btnChuiFeng', 'btnRanLie',
             'btnYanFeng', 'btnJueYan', 'btnYingBa', 'btnHuiShi', 'btnHuiShi2', 'btnZuoXing', 'btnZhengBai', 'btnTaoJin', 'btnYaoWu'].forEach(id => {
                const b = document.getElementById(id);
                if (b) b.disabled = true;
            });
            return;
        }
        const btnUse = document.getElementById('btnUse'); const btnEquip = document.getElementById('btnPlayEquip');
        const btnDiscard = document.getElementById('btnDiscard'); const btnCancel = document.getElementById('btnCancelTarget');
        const btnZhangBa = document.getElementById('btnZhangBa'); const btnXingHun = document.getElementById('btnXingHun');
        const btnZhiZhe = document.getElementById('btnZhiZhe');
        const btnBoLie2 = document.getElementById('btnBoLie2');
        const btnJiJiao = document.getElementById('btnJiJiao');
        const btnRanLie = document.getElementById('btnRanLie');
        const btnYanFeng = document.getElementById('btnYanFeng');
        const btnJueYan = document.getElementById('btnJueYan');
        const btnDuoWei = document.getElementById('btnDuoWei');
        const btnChuiFeng = document.getElementById('btnChuiFeng');
        const cur = players[currentPlayerIndex];
        const isPlayerTurn = gameStarted && players.length > 0 && cur && cur.isHuman && cur.isAlive;
        if (!isPlayerTurn || animationLock || pauseCount > 0) { btnUse.disabled = true; btnEquip.disabled = true; btnDiscard.disabled = true; btnCancel.disabled = true; btnZhangBa.disabled = true; btnXingHun.disabled = true; if (btnZhiZhe) btnZhiZhe.disabled = true; if (btnBoLie2) btnBoLie2.disabled = true; if (btnJiJiao) btnJiJiao.disabled = true; if (btnBoLie2) btnBoLie2.disabled = true; ['btnGeDing', 'btnXiaoYao', 'btnRanLie', 'btnYanFeng', 'btnJueYan', 'btnDuoWei', 'btnChuiFeng', 'btnRecast', 'btnYingBa', 'btnHuiShi', 'btnHuiShi2', 'btnZuoXing', 'btnZhengBai', 'btnTaoJin', 'btnYaoWu'].forEach(id => { const b = document.getElementById(id); if (b) { b.disabled = true; if (id === 'btnRecast') b.style.display = 'none'; } }); return; }
        if (hasSkill(cur, 'xingHun') && currentPhase === '出牌阶段') { btnXingHun.disabled = xinghunUsedThisTurn; }
        else { btnXingHun.disabled = true; }
        if (btnZhiZhe) {
            if (hasSkill(cur, 'zhiZhe') && currentPhase === '出牌阶段') { btnZhiZhe.disabled = !!cur.usedZhiZhe; }
            else { btnZhiZhe.disabled = true; }
        }
        if (btnBoLie2) {
            if (hasSkill(cur, 'boLie') && currentPhase === '出牌阶段') { btnBoLie2.disabled = (cur.lieCharge || 0) < 2; }
            else btnBoLie2.disabled = true;
        }
        const btnRecast = document.getElementById('btnRecast');
        if (btnRecast) {
            const _rcMe = players[currentPlayerIndex];
            const _rcOk = currentPhase === '出牌阶段' && !!selectedHandCard && isRecastable(_rcMe, selectedHandCard);
            const canRecast = _rcOk && !animationLock && pauseCount === 0;
            btnRecast.style.display = _rcOk ? '' : 'none';
            btnRecast.disabled = !canRecast;
        }
        const btnGeDing = document.getElementById('btnGeDing');
        if (btnGeDing) {
            const ownsGd = hasSkill(_curOwner, 'geDing');
            btnGeDing.style.display = ownsGd ? '' : 'none';
            btnGeDing.disabled = !(ownsGd && (currentPhase === '出牌阶段' || currentPhase === '结束阶段')
                && !cur.geDingUsedThisTurn && !animationLock && pauseCount === 0);
        }
        const btnXiaoYao = document.getElementById('btnXiaoYao');
        if (btnXiaoYao) {
            const ownsXy = hasSkill(_curOwner, 'xiaoYao');
            btnXiaoYao.style.display = ownsXy ? '' : 'none';   // 没有该技能就不显示
            if (ownsXy && currentPhase === '出牌阶段') { btnXiaoYao.disabled = !!cur.usedXiaoYaoThisTurn; }
            else btnXiaoYao.disabled = true;
        }
        if (btnJiJiao) {
            if (hasSkill(cur, 'jiJiao') && currentPhase === '出牌阶段') { btnJiJiao.disabled = !!cur.jiJiaoUsedThisTurn; }
            else btnJiJiao.disabled = true;
        }
        if (btnRanLie) {
            if (hasSkill(cur, 'ranLie') && currentPhase === '出牌阶段') { btnRanLie.disabled = !!cur.usedRanLie; }
            else btnRanLie.disabled = true;
        }
        if (btnYanFeng) {
            if (hasSkill(cur, 'yanFeng') && currentPhase === '出牌阶段') { btnYanFeng.disabled = !!cur.usedYanFeng; }
            else btnYanFeng.disabled = true;
        }
        if (btnJueYan) {
            if (hasSkill(cur, 'jueYan') && currentPhase === '出牌阶段') { btnJueYan.disabled = !!cur.usedJueYan; }
            else btnJueYan.disabled = true;
        }
        if (btnDuoWei) {
            if (hasSkill(cur, 'duoWei') && currentPhase === '出牌阶段') { btnDuoWei.disabled = !!cur.duoWeiUsedThisTurn; }
            else btnDuoWei.disabled = true;
        }
        if (btnChuiFeng) {
            if (hasSkill(cur, 'chuiFeng') && currentPhase === '出牌阶段') { btnChuiFeng.disabled = false; }
            else btnChuiFeng.disabled = true;
        }
        const btnYingBa = document.getElementById('btnYingBa');
        if (btnYingBa) {
            if (hasSkill(cur, 'yingBa') && currentPhase === '出牌阶段') btnYingBa.disabled = !!cur.usedYingBaThisTurn;
            else btnYingBa.disabled = true;
        }
        const btnHuiShi = document.getElementById('btnHuiShi');
        if (btnHuiShi) {
            if (hasSkill(cur, 'huiShi') && currentPhase === '出牌阶段') btnHuiShi.disabled = !!cur.usedHuiShiThisTurn || (cur.maxHp || 1) >= 10;
            else btnHuiShi.disabled = true;
        }
        const btnHuiShi2 = document.getElementById('btnHuiShi2');
        if (btnHuiShi2) {
            if (hasSkill(cur, 'huiShi2') && currentPhase === '出牌阶段') btnHuiShi2.disabled = !!cur.usedHuiShi2 || (cur.maxHp || 1) <= 2;
            else btnHuiShi2.disabled = true;
        }
        const btnZuoXing = document.getElementById('btnZuoXing');
        if (btnZuoXing) {
            if (hasSkill(cur, 'zuoXing') && currentPhase === '出牌阶段') {
                const _zxGranter = zuoXingGranterOf(cur);
                btnZuoXing.disabled = !(_zxGranter && _zxGranter.isAlive && _zxGranter.maxHp > 1 && zuoXingUsableNames(cur).length > 0);
            } else btnZuoXing.disabled = true;
        }
        const btnZhengBai = document.getElementById('btnZhengBai');
        if (btnZhengBai) {
            if (hasSkill(cur, 'zhengBai') && currentPhase === '出牌阶段') {
                const _zbPool = cur.hand.filter(c => !(cur.zhengBaiBanPoints || []).includes(c.point));
                const _zbTargets = players.filter(p => p.isAlive && p.id !== cur.id && getDistance(cur, p) <= getAttackRange(cur));
                btnZhengBai.disabled = !(_zbPool.length >= 2 && _zbTargets.length > 0);
            } else btnZhengBai.disabled = true;
        }
        const btnTaoJin = document.getElementById('btnTaoJin');
        if (btnTaoJin) {
            if (hasSkill(cur, 'taoJin') && currentPhase === '出牌阶段') {
                btnTaoJin.disabled = !!cur.taoJinUsedThisTurn || !cur.hand.some(c => daiweiCannotUseNow(c));
            } else btnTaoJin.disabled = true;
        }
        const btnYaoWu = document.getElementById('btnYaoWu');
        if (btnYaoWu) {
            if (hasSkill(cur, 'yaoWu') && currentPhase === '出牌阶段') {
                btnYaoWu.disabled = (cur.yaoWuUsedThisTurn || 0) >= cur.hp || !yaoWuCanUse(cur);
            } else btnYaoWu.disabled = true;
        }
        if (currentPhase === '弃牌阶段') {
            btnUse.disabled = true; btnEquip.disabled = true; btnCancel.disabled = true; btnZhangBa.disabled = true;
            const need = Math.max(0, countHandForLimit(cur) - getHandLimit(cur));
            btnDiscard.disabled = (discardSelectedCards.length !== need);
            btnDiscard.textContent = `确认弃牌（${discardSelectedCards.length}/${need}）`;
            return;
        }
        btnDiscard.textContent = '确认弃牌';
        if (currentPhase === '出牌阶段') {
            btnDiscard.disabled = true;
            const self = cur;
            const hasZhangBa = hasWeapon(self, '丈八蛇矛');
            const canZhangBa = hasZhangBa && self.hand.filter(c => canUseAsOriginal(self, c)).length >= 2;
            btnZhangBa.disabled = !canZhangBa;
            if (selectedHandCard) {
                const effName = selectedEffectiveName || selectedHandCard.name;
                const isVirtual = hasSkill(self, 'tieSuo') && isVirtualCard(self, selectedHandCard);
                const isIronChain = effName === '铁索连环' || isVirtual;
                const isWasted = isCardVirtualIronChain(self, selectedHandCard) && effName !== '铁索连环';
                if (isWasted) {
                    if (hasSkill(self, 'tieSuo')) { btnEquip.disabled = true; btnUse.disabled = false; btnCancel.disabled = true; }
                    else { btnEquip.disabled = true; btnUse.disabled = true; btnCancel.disabled = true; }
                }
                else if (isIronChain) { btnEquip.disabled = true; btnUse.disabled = false; btnCancel.disabled = (selectedIronChainTargets.length === 0); }
                else if (effName === '闪电') { btnEquip.disabled = true; btnUse.disabled = false; btnCancel.disabled = true; }
                else {
                    btnEquip.disabled = !(selectedHandCard.type === 'equip');
                    let canUse = false;
                    if (SHA_NAMES.includes(effName)) canUse = !shaUsedThisTurn || hasWeapon(self, '诸葛连弩') || (selectedHandCard && selectedHandCard._lingXinBasic && SHA_NAMES.includes(selectedHandCard.name)) || (selectedTargetPlayer !== null && !!players[selectedTargetPlayer] && ziJinIgnoreLimit(self, players[selectedTargetPlayer]));
                    else if (effName === '酒') canUse = !wineUsedThisTurn || !!(selectedHandCard && selectedHandCard._lingXinBasic && selectedHandCard.name === '酒');
                    else canUse = ['决斗','过河拆桥','顺手牵羊','无中生有','南蛮入侵','万箭齐发','桃园结义','火攻','五谷丰登','铁索连环','乐不思蜀','兵粮寸断','闪电','桃','借刀杀人'].includes(effName);
                    if (effName === '火攻' && selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (!t || t.hand.length === 0) canUse = false; }
                    if (effName === '借刀杀人' && selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (!t || !t.equipment.weapon) canUse = false; }
                    btnUse.disabled = !canUse; btnCancel.disabled = (selectedTargetPlayer === null);
                }
            } else { btnEquip.disabled = true; btnUse.disabled = true; btnCancel.disabled = true; }
        } else { btnUse.disabled = true; btnEquip.disabled = true; btnDiscard.disabled = true; btnCancel.disabled = true; btnZhangBa.disabled = true; }
    }
    
    function isVirtualCard(player, card) { if (!hasSkill(player, 'tieSuo')) return false; return isCardVirtualIronChain(player, card); }
    
    // 祭风卧龙：星级条件面板（七条条件 + 当前是否满足 + 下一枚要判定哪颗星）
    function renderStarPanel(p) {
        const nextIndex = 8 - p.starCount;             // 下一枚会失去的星编号（1..7；星为 0 时是 8）
        const nextCond = STAR_CONDITIONS[nextIndex - 1];
        let nextText;
        if (!nextCond) {
            nextText = '无（星已全部失去）';
        } else if (nextCond.kind === 'event') {
            nextText = `${nextIndex}号 · ${nextCond.text}（对应事件成立时免伤）`;
        } else {
            const ok = !!nextCond.check(p, null);
            nextText = `${nextIndex}号 · ${nextCond.text} ${ok ? '✓已满足 → 免伤' : '✗未满足 → 会吃 7 点雷伤'}`;
        }
        const items = STAR_CONDITIONS.map(c => {
            const lost = c.id < nextIndex;
            const isNext = c.id === nextIndex;
            let mark = '⚡', cls = 'st-event';
            if (lost) { mark = '✕'; cls = 'st-lost'; }
            else if (c.kind === 'state') {
                const ok = !!c.check(p, null);
                mark = ok ? '✓' : '✗';
                cls = ok ? 'st-yes' : 'st-no';
            }
            const tip = `${c.id}号星：${c.text}` + (c.kind === 'event' ? '（只在对应事件发生时成立）' : '');
            return `<span class="st-item ${cls}${isNext ? ' st-next' : ''}" title="${tip}">${c.id}${mark} ${c.text}</span>`;
        }).join('');
        return `<div class="star-panel">
                    <div class="star-title">✨星:${p.starCount}/7 · 累计扣减:${p.hpLossAccum}/7</div>
                    <div class="star-title" style="color:#c9a94e">下一个判定：${nextText}</div>
                    <div class="star-items">${items}</div>
                </div>`;
    }

    function renderPlayers() {
        const grid = document.getElementById('playersGrid'); if (!grid) return; grid.innerHTML = '';
        const curSlot = document.getElementById('currentGeneralSlot'); if (curSlot) curSlot.innerHTML = '';
        players.forEach((p, idx) => {
            const card = document.createElement('div'); card.className = 'player-card';
            if (idx === currentPlayerIndex && p.isAlive) card.classList.add('active-turn');
            if (p.isHuman) card.classList.add('self-player');
            if (!p.isAlive) card.classList.add('dead');
            if (p.hp <= 0 && p.isAlive) card.classList.add('dying');
            if (chainedPlayers.has(p.id)) card.classList.add('chained');
            if (selectedIronChainTargets.includes(idx)) card.classList.add('chain-selected');
            if (selectedTargetPlayer === idx) card.classList.add('target-chosen');
            if (currentPhase === '出牌阶段' && players[currentPlayerIndex]?.isHuman && selectedHandCard && p.isAlive) {
                const cur = players[currentPlayerIndex];
                const _blockedByPingDing = pingDingBlocksTarget(cur, p);
                const isIron = selectedHandCard.name === '铁索连环' || (selectedHandCard.isFu && selectedHandCard.fu === '铁索连环') || isVirtualCard(cur, selectedHandCard);
                const isFireAttack = selectedHandCard.name === '火攻';
                const isJieDao = selectedHandCard.name === '借刀杀人';
                if (_blockedByPingDing) { /* 平定：不能指定有标记者为其目标（见规则） */ }
                else if (isIron) { card.classList.add('target-highlight'); }
                else if (isJieDao) { if (p.equipment.weapon) card.classList.add('target-highlight'); }
                else if (!SHA_NAMES.includes(selectedHandCard.name) || selectedHandCard.name === '闪电') {
                    if (isFireAttack) { card.classList.add('target-highlight'); }
                    else if (idx !== currentPlayerIndex) { card.classList.add('target-highlight'); }
                }
            }
            card.dataset.playerIndex = idx;
            let humanLabel = '';
            if (p.isHuman) { humanLabel = gameMode === 'pvp' ? `(玩家${idx + 1})` : '(你)'; }
            // 武将牌立绘：只给配置了 art 的武将显示，靠 background-size:cover 自动裁剪
            const artPath = generalDef(p.general).art;
            // 单文件 P2P 版会把图片内联成 data URL（window.__EVO_ART__）；服务端版走同目录相对路径
            const artUrl = artPath
                ? ((window.__EVO_ART__ && window.__EVO_ART__[artPath]) || encodeURI(artPath))
                : '';
            const artHtml = artPath
                ? `<div class="pp-art${p.isAlive ? '' : ' dead-art'}" style="background-image:url('${artUrl}')"></div>`
                : '';
            card.innerHTML = `
                ${artHtml}
                <div class="player-header">
                    <span class="general-name">${generalDef(p.general).name} ${humanLabel}${!p.isAlive ? '💀' : ''}${p.hp <= 0 && p.isAlive ? '💔' : ''}</span>
                    <span class="hp-bar">❤️${hpText(p.hp)}/${hpText(p.maxHp)}${(p.armor || 0) > 0 ? ' 🛡' + p.armor : ''}</span>
                    <span class="hand-count">手牌:${p.hand.length}</span>
                </div>
                <div>身份:${p.identity}</div>
                ${hasSkill(p, 'fengLiao') ? '<div style="color:gold">转换:' + (p.yinYang || '阳') + '</div>' : ''}
                ${chainedPlayers.has(p.id) ? '<div style="color:#ff6b6b">⛓️铁索</div>' : ''}
                ${p.wineBuff ? '<div style="color:#ffaa00">🍶酒效果:下一杀+1</div>' : ''}
                ${hasMagneticCard(p) ? '<div style="color:#4dd0ff">🧲磁</div>' : ''}
                ${hasSkill(p, 'huiTian') && p.hasHuiTian ? '<div style="color:#ff88ff">回天</div>' : ''}
                ${hasSkill(p, 'rangXing') ? renderStarPanel(p) : ''}
                ${p.flipped ? '<div style="color:#ff88ff">🔄背面朝上（下个回合跳过）</div>' : ''}
                ${hasSkill(p, 'panXing') ? `<div style="color:#c9a94e">判行状态:${p.panXingState || '阳'}</div>` : ''}
                ${hasSkill(p, 'boLie') ? `<div style="color:#7fd6c0">搏烈蓄力:${p.lieCharge || 0}/2</div>` : ''}
                ${hasSkill(p, 'longTeng') ? `<div style="color:#9fd0ff">龙腾 · 极剿:${p.jiJiaoTotal || 0}次${p.qingSongDisabled ? ' · 清颂失效中' : ''}</div>` : ''}
                ${hasSkill(p, 'weiShui') ? `<div style="color:#7fd6f0">渭水标记:${p.weiShuiMarks || 0}</div>` : ''}
                ${hasSkill(p, 'touSong') ? `<div style="color:#e0c070">投颂:${p.touSongState || '昔'}${p.touSongLastType ? ' · 已记录:' + ({ basic: '基本牌', trick: '锦囊牌', equip: '装备牌' }[p.touSongLastType] || p.touSongLastType) : ' · 未记录'}</div>` : ''}
                ${hasSkill(p, 'shenHe') ? `<div style="color:#c9a0ff">神喝:${p.shenHeState || '阳'}</div>` : ''}
                ${(p.cancelNext && p.cancelNext.length) ? `<div style="color:#ff9f1a">明洪:待取消 → ${p.cancelNext.map(k => k === 'heal' ? '回复体力' : k === 'draw' ? '摸牌' : '回合').join('、')}</div>` : ''}
                ${hasSkill(p, 'xianShen') ? `<div style="color:#9fb4c8">翻面次数:${p.flipCount || 0}${p.usedXianShen ? '（献身已用）' : ' / 献身需 3'}</div>` : ''}
                ${(p.forbidTypes && p.forbidTypes.length) ? '<div style="color:#ff9f1a">🚫本回合禁用:' + p.forbidTypes.map(typeName).join('/') + '</div>' : ''}
                ${hasSkill(p, 'wangSe') ? `<div style="color:${p.wangSeDisabled ? '#888' : '#7fd6c0'}">望色:${p.wangSeDisabled ? '本回合失效' : '可用'}${(p.wangSeTransferId !== null && p.wangSeTransferId !== undefined && players[p.wangSeTransferId]) ? ' · 待转移→' + players[p.wangSeTransferId].name : ''}</div>` : ''}
                ${pingDingCountOf(p) > 0 ? `<div style="color:#ffb347">☄️平定标记:${pingDingCountOf(p)}</div>` : ''}
                ${hasSkill(p, 'quanKong') ? `<div style="color:${p.quanKongDisabled ? '#888' : '#c9a94e'}">權空:记录 ${(p.quanKongTypes || []).map(typeName).join('/') || '无'}${p.quanKongDisabled ? '（本回合失效）' : ''}</div>` : ''}
                ${hasSkill(p, 'shabao') ? `<div style="color:#c58cff">沙包:X=${p.shabaoCount || 0}</div>` : ''}
                ${hasSkill(p, 'ziJin') ? `<div style="color:#9fb4c8">献图:${(p.xianTuPlayers && p.xianTuPlayers.length) ? p.xianTuPlayers.map(id => (players[id] ? players[id].name : id)).join('、') : '无'}${(p.ziJinMark !== null && p.ziJinMark !== undefined && players[p.ziJinMark]) ? ' · 立约:' + players[p.ziJinMark].name + '(无限制)' : ''}${p.junTuBonus ? ' · 君途(上限+2)' : ''}${p.junTuSubOff ? ' · 花括号已删' : ''}</div>` : ''}
                <div class="equip-area">武器:${p.equipment.weapon?.name||'无'} 防具:${p.equipment.armor?.name||'无'} +1:${p.equipment.jia1?.name||'无'} -1:${p.equipment.jian1?.name||'无'}</div>
                <div class="judge-area">判定区:${p.judgeArea.map(c => `<span class="judge-card">${c.name}${c._judgeFuName ? '（赋:' + c._judgeFuName + '）' : ''}</span>`).join(' ')||'无'}</div>
            `;
            const isCurrentSeat = (gameMode === 'pvp' || gameMode === 'ai')
                ? (idx === currentPlayerIndex)
                : p.isHuman;
            if (!isCurrentSeat) {
                // 其他武将：在牌脚下追加「简化手牌区」（只显示张数和小牌背，不暴露牌面）
                card.classList.add('other-player');
                const mini = document.createElement('div');
                mini.className = 'mini-hand';
                const handCount = p.hand.length;
                const shown = Math.min(handCount, 8);
                mini.innerHTML = `<div class="mini-hand-title">手牌 ${handCount}</div><div class="mini-cards">${'<span class="mini-card"></span>'.repeat(shown)}${handCount > shown ? `<span class="mini-more">+${handCount - shown}</span>` : ''}</div>`;
                card.appendChild(mini);
            }
            card.addEventListener('click', () => {
                if (pauseCount > 0) return;
                if (currentPhase === '出牌阶段' && players[currentPlayerIndex]?.isHuman && selectedHandCard && !animationLock && p.isAlive) {
                    if (pingDingBlocksTarget(players[currentPlayerIndex], p)) { log(`平定：${p.name} 的「平定」标记未解除，本回合前 X 张牌不能指定其为目标`); return; }
                    const cur = players[currentPlayerIndex];
                    const effName = selectedEffectiveName || selectedHandCard.name;
                    const isIronChain = effName === '铁索连环' || isVirtualCard(cur, selectedHandCard);
                    if (isIronChain) {
                        const pos = selectedIronChainTargets.indexOf(idx);
                        if (pos === -1) { if (selectedIronChainTargets.length < 2) { selectedIronChainTargets.push(idx); log(`选择铁索目标: ${p.name}（${selectedIronChainTargets.length}/2）`); } else { log('最多选择2个铁索目标'); } }
                        else { selectedIronChainTargets.splice(pos, 1); log(`取消铁索目标: ${p.name}`); }
                        selectedTargetPlayer = null; refreshUI(); return;
                    }
                    if (effName === '闪电') { selectedTargetPlayer = idx; log(`选择目标: ${p.name}`); refreshUI(); return; }
                    if (effName === '火攻') { selectedTargetPlayer = idx; log(`选择目标: ${p.name}`); refreshUI(); return; }
                    if (effName === '借刀杀人') { if (!p.equipment.weapon) { log(`${p.name} 没有武器`); return; } selectedTargetPlayer = idx; log(`选择目标: ${p.name}`); refreshUI(); return; }
                    if (idx === currentPlayerIndex) return;
                    if (SHA_NAMES.includes(effName)) { const d = getDistance(players[currentPlayerIndex], p); const r = getAttackRange(players[currentPlayerIndex]); if (d > r && !ziJinIgnoreLimit(players[currentPlayerIndex], p)) { log(`距离${d}超过攻击范围${r}`); return; } }
                    selectedTargetPlayer = idx; log(`选择目标: ${p.name}`); refreshUI();
                }
            });
            // 当前回合武将放进左下角玩家台，其余武将留在上方「其他武将」区
            (isCurrentSeat && curSlot ? curSlot : grid).appendChild(card);
        });
    }
    
    function renderSelfHand() {
        const wrapper = document.getElementById('handAreasWrapper'); if (!wrapper) return;
        const prevSlots = collectHandSlots(wrapper);
        const prevOwner = (typeof _handRenderOwner === 'number') ? _handRenderOwner : null;
        wrapper.innerHTML = '';
        let nextOwner = null;
        const handleCardClick = (p, idx, card) => {
            // 联机：点自己的牌却没反应时，把原因写进游戏日志（便于排查"点了没效果"）
            var _bail = function (why) {
                if (ONLINE && idx === currentPlayerIndex) log('⚠ 点击被忽略：' + why);
            };
            if (!gameStarted) { _bail('对局未开始'); return; }
            if (!p.isHuman) { return; }
            if (animationLock) { _bail('出牌动画锁定中（等一下再点）'); return; }
            if (!p.isAlive) { _bail('角色已阵亡'); return; }
            if (pauseCount > 0) { _bail('引擎正在等待输入（pause=' + pauseCount + '）'); return; }
            if (idx !== currentPlayerIndex) {
                if (typeof mySeatOnline === 'number' && idx === mySeatOnline && ONLINE) {
                    log('⚠ 点击被忽略：现在不是你的回合（阶段=' + currentPhase + '，轮到座位' + (currentPlayerIndex + 1) + '）');
                }
                return;
            }
            if (currentPhase === '弃牌阶段') {
                if (card.magnetic || card.isFu || card._zhiZheCopy) { log('磁牌/赋牌/智哲复制牌不计入手牌上限，不可弃置'); return; }
                // 征拜：本回合不能弃置与征拜弃置牌点数相同的牌
                if (p && p.zhengBaiBanPoints && p.zhengBaiBanPoints.length && p.zhengBaiBanPoints.indexOf(card.point) !== -1) {
                    log(`弃牌：本回合不能弃置点数为 ${card.point} 的【${card.name}】`); return;
                }
                const pos = discardSelectedCards.indexOf(card);
                if (pos === -1) { discardSelectedCards.push(card); } else { discardSelectedCards.splice(pos, 1); }
                refreshUI();
                return;
            }
            if (currentPhase === '出牌阶段') {
                if (selectedHandCard === card) { selectedHandCard = null; selectedEffectiveName = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; }
                selectedTargetPlayer = null; selectedIronChainTargets = [];
                // 赋牌：选中时弹窗选牌名
                if (card.isFu && card.fu) {
                    const selfUsable = canUseNameNow(p, card.name);
                    const fuUsable = canUseNameNow(p, card.fu);
                    if (selfUsable && fuUsable) {
                        // 两者都可用：弹窗选
                        requestHumanChoice(`赋牌【${card.name}】：选择用哪个牌名`, [
                            { label: `本身牌名：${card.name}`, value: card.name },
                            { label: `赋牌名：${card.fu}`, value: card.fu }
                        ]).then(chosenName => {
                            if (!chosenName) { selectedHandCard = null; selectedEffectiveName = null; refreshUI(); return; }
                            selectedHandCard = card;
                            selectedEffectiveName = chosenName;
                            refreshUI();
                        });
                        return;
                    } else if (fuUsable && !selfUsable) {
                        selectedHandCard = card; selectedEffectiveName = card.fu; refreshUI(); return;
                    }
                }
                // 【格定】：非红桃牌 → 直接以展示的牌名选中（这样按钮、目标判断都用对的名字）
                const _gd = p.geDingName;
                // 【白莲】：杀只能当无中生有或桃使用，点选时让玩家选一个
                if (hasSkill(p, 'baiLian') && SHA_NAMES.includes(card.name)) {
                    selectedHandCard = card;
                    selectedEffectiveName = null;
                    requestHumanChoice(`【白莲】${card.name} 只能当作无中生有或桃使用：`, [
                        { label: '当【无中生有】使用', value: '无中生有' },
                        { label: '当【桃】使用', value: '桃' }
                    ], p).then(choice => {
                        if (!choice) { selectedHandCard = null; selectedEffectiveName = null; refreshUI(); return; }
                        selectedHandCard = card;
                        selectedEffectiveName = choice;
                        refreshUI();
                    });
                    refreshUI();
                    return;
                }
                selectedHandCard = card;
                selectedEffectiveName = (_gd && card.suit !== '♥' && _gd !== card.name) ? _gd : card.name;
                if (_gd && card.suit !== '♥' && _gd !== card.name) {
                    log(`格定：${card.name} 作为【${_gd}】使用`);
                }
                refreshUI();
            }
        };
        const renderCardEl = (p, idx, card, isCurrent) => {
            const cardEl = document.createElement('div');
            cardEl.className = 'card-slot';
            cardEl.dataset.uid = card.uid || '';
            cardEl._cardData = card;
            const selUid = selectedHandCard ? selectedHandCard.uid : null;
            if (selUid && card.uid === selUid) cardEl.classList.add('selected');
            const discardUids = (discardSelectedCards || []).map(c => c && c.uid);
            if (card.uid && discardUids.indexOf(card.uid) !== -1) cardEl.classList.add('discard-selected');
            if (isCardVirtualIronChain(p, card)) cardEl.classList.add('virtual-card');
            if (card.magnetic) cardEl.classList.add('magnetic-card');
            if (card.isFu) cardEl.classList.add('fu-card');
            if (card._luanLocked) cardEl.classList.add('luan-locked-card');
            const _zbBanned = !!(isCurrent && p && p.zhengBaiBanPoints && p.zhengBaiBanPoints.length && p.zhengBaiBanPoints.indexOf(card.point) !== -1);
            if (_zbBanned) cardEl.classList.add('zheng-bai-banned');
            if (isCurrent && currentPhase === '弃牌阶段' && (card.magnetic || card.isFu || _zbBanned)) cardEl.classList.add('discard-disabled');
            if (!isCurrent) cardEl.classList.add('readonly');
            // 联机/P2P：不是自己的手牌就显示牌背（房主端的本地状态是真牌，也必须遮起来）
            var hideOthers = ONLINE && typeof mySeatOnline === 'number' && typeof idx === 'number' && idx !== mySeatOnline;
            if (card._hidden || hideOthers) {
                cardEl.classList.add('card-hidden');
                cardEl.innerHTML = '<span class="card-back">🂠</span>';
                return cardEl;
            }
            const redSuit = card.color ? card.color === 'red' : (card.suit === '♥' || card.suit === '♦');
            cardEl.innerHTML = `<span class="card-suit${redSuit ? ' red' : ''}"><span class="card-rank">${card.suit}</span><span class="card-point">${card.point}</span></span>`
                + `<span class="card-watermark${redSuit ? ' red' : ''}">${card.suit}</span>`
                + `<span class="card-name">${card.name}</span>`
                + `${card.isFu && card.fu ? `<span class="fu-name">赋：${card.fu}</span>` : ''}`
                + `${card._zhiZheCopy ? ` <span style="color:#4dd0ff">⚡${card._zhiZheLocked ? '已收回' : '复制'}</span>` : ''}${card._luanLocked ? ' <span style="color:#ffd479">🔒</span>' : ''}`
                + `${_zbBanned ? '<span class="zb-ban-tag">无法弃置</span>' : ''}`;
            cardEl.addEventListener('click', function(e) { e.stopPropagation(); handleCardClick(p, idx, card); });
            return cardEl;
        };
        if (gameMode === 'pvp' || gameMode === 'ai') {
            // 手牌区只放当前回合玩家的手牌；其他人的手牌在上面以「简化手牌区」呈现
            // AI 对战：所有角色都是 AI，主视角跟随当前回合角色
            const p = players[currentPlayerIndex];
            if (!p || (gameMode !== 'ai' && !p.isHuman)) { _handRenderOwner = null; return; }
            const idx = currentPlayerIndex;
            nextOwner = idx;
            const area = document.createElement('div'); area.className = 'hand-area';
            const title = document.createElement('div'); title.className = 'hand-area-title';
            title.textContent = gameMode === 'ai' ? `AI${idx + 1} 的手牌（当前回合）` : `玩家${idx + 1} 的手牌（当前回合）`;
            area.appendChild(title);
            const container = document.createElement('div'); container.className = 'hand-cards-container';
            p.hand.forEach(card => { container.appendChild(renderCardEl(p, idx, card, true)); });
            area.appendChild(container);
            const hint = document.createElement('div'); hint.className = 'target-select-hint'; hint.id = 'targetHint'; area.appendChild(hint);
            wrapper.appendChild(area);
        } else {
            const self = players.find(p => p.isHuman);
            const idx = self ? self.id : 0;
            nextOwner = self ? idx : null;
            const area = document.createElement('div'); area.className = 'hand-area';
            const title = document.createElement('div'); title.className = 'hand-area-title'; title.textContent = '我的手牌';
            area.appendChild(title);
            const container = document.createElement('div'); container.className = 'hand-cards-container';
            if (self) { self.hand.forEach(card => { container.appendChild(renderCardEl(self, idx, card, true)); }); }
            area.appendChild(container);
            const hint = document.createElement('div'); hint.className = 'target-select-hint'; hint.id = 'targetHint'; area.appendChild(hint);
            wrapper.appendChild(area);
        }
        flushHandDiff(wrapper, prevSlots, prevOwner, nextOwner);
    }

    // ================== 手牌获得 / 使用(失去) 动效 ==================
    let _handRenderOwner = null;

    function collectHandSlots(wrapper) {
        const map = {};
        if (!wrapper) return map;
        wrapper.querySelectorAll('.card-slot').forEach(el => {
            const uid = el.dataset.uid;
            if (!uid) return;
            map[uid] = { rect: el.getBoundingClientRect(), clone: el.cloneNode(true), card: el._cardData };
        });
        return map;
    }

    function spawnCardRing(rect, kind) {
        if (!rect) return;
        const ring = document.createElement('div');
        ring.className = 'card-fx-ring ' + kind;
        const size = Math.max(rect.width, rect.height) * 1.15;
        ring.style.left = (rect.left + rect.width / 2) + 'px';
        ring.style.top = (rect.top + rect.height / 2) + 'px';
        ring.style.width = size + 'px';
        ring.style.height = size + 'px';
        document.body.appendChild(ring);
        setTimeout(() => ring.remove(), 700);
    }

    function playCardGainEffect(el) {
        if (!el) return;
        el.classList.add('card-gain');
        setTimeout(() => el.classList.remove('card-gain'), 620);
        spawnCardRing(el.getBoundingClientRect(), 'gain');
    }

    function playCardLeaveEffect(entry, isDiscard) {
        if (!entry || !entry.rect) return;
        const r = entry.rect;
        const kind = isDiscard ? 'lose' : 'use';
        spawnCardRing(r, kind);
        const ghost = entry.clone;
        if (!ghost) return;
        ghost.classList.add('card-ghost', kind);
        ghost.style.left = r.left + 'px';
        ghost.style.top = r.top + 'px';
        ghost.style.width = r.width + 'px';
        ghost.style.height = r.height + 'px';
        ghost.style.transition = 'none';
        ghost.style.opacity = '1';
        document.body.appendChild(ghost);
        const deck = getDeckPosition() || { x: window.innerWidth / 2, y: 40 };
        const dx = deck.x - (r.left + r.width / 2);
        const dy = deck.y - (r.top + r.height / 2);
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                ghost.style.transition = '';
                ghost.style.transform = `translate(${dx}px, ${dy}px) scale(.4) rotate(${isDiscard ? 6 : -8}deg)`;
                ghost.style.opacity = '0';
            });
        });
        setTimeout(() => ghost.remove(), 620);
    }

    // 与上一帧手牌快照对比：新出现的牌播「获得」，消失的牌播「使用/失去」
    function flushHandDiff(wrapper, prevSlots, prevOwner, nextOwner) {
        const sameOwner = prevOwner !== null && prevOwner === nextOwner;
        if (sameOwner) {
            const isDiscardPhase = (currentPhase === '弃牌阶段');
            const newSlots = {};
            wrapper.querySelectorAll('.card-slot').forEach(el => {
                const uid = el.dataset.uid;
                if (uid) newSlots[uid] = el;
            });
            Object.keys(newSlots).forEach(uid => {
                if (!prevSlots[uid]) playCardGainEffect(newSlots[uid]);
            });
            Object.keys(prevSlots).forEach(uid => {
                if (!newSlots[uid]) playCardLeaveEffect(prevSlots[uid], isDiscardPhase);
            });
        }
        _handRenderOwner = nextOwner;
    }

    function updateAIConfigUI() {
        const count = parseInt(document.getElementById('inputPlayerCount').value) || 3;
        const mySeat = parseInt(document.getElementById('inputMySeat').value) || 0;
        const container = document.getElementById('aiConfigList');
        // 武将下拉项由武将表生成，新增武将不用再手改这里
        const generalOptions = Object.keys(GENERALS).map(name => `<option value="${name}">${GENERALS[name].name}</option>`).join('');
        container.innerHTML = '';
        aiConfigs = [];
        for (let i = 0; i < count; i++) {
            if (i === mySeat) continue;
            const div = document.createElement('div');
            div.className = 'ai-config-item';
            div.innerHTML = `<label>座位${i} (AI):</label>
                <select class="ai-general-select" data-seat="${i}">${generalOptions}</select>
                <select class="ai-identity-select" data-seat="${i}"><option value="阵营一">阵营一</option><option value="阵营二">阵营二</option></select>`;
            container.appendChild(div);
            aiConfigs.push({ seat: i, general: '白板', identity: '阵营一' });
        }
        container.querySelectorAll('.ai-general-select').forEach(sel => { sel.addEventListener('change', (e) => { const seat = parseInt(e.target.dataset.seat); const cfg = aiConfigs.find(c => c.seat === seat); if (cfg) cfg.general = e.target.value; }); });
        container.querySelectorAll('.ai-identity-select').forEach(sel => { sel.addEventListener('change', (e) => { const seat = parseInt(e.target.dataset.seat); const cfg = aiConfigs.find(c => c.seat === seat); if (cfg) cfg.identity = e.target.value; }); });
    }

    // 人机对战：生成"我的武将"选项（同样由武将表驱动）
    function renderPveGeneralSelector() {
        const box = document.getElementById('generalSelector');
        if (!box) return;
        box.innerHTML = '';
        Object.keys(GENERALS).forEach((name, i) => {
            const span = document.createElement('span');
            span.className = 'general-option' + (i === 0 ? ' selected' : '');
            span.dataset.general = name;
            span.textContent = `${GENERALS[name].name} (${hpText(GENERALS[name].hp)}血)`;
            span.addEventListener('click', () => {
                box.querySelectorAll('.general-option').forEach(e => e.classList.remove('selected'));
                span.classList.add('selected');
            });
            box.appendChild(span);
        });
        applyGeneralTooltips(box);
    }

    // 武将选项的悬停提示：「武将名（N血）」+ 技能名【标签】
    function generalOptionTitle(generalName) {
        const def = generalDef(generalName);
        const text = def.skills.length === 0 ? '无技能' : def.skills.map(id => {
            const s = SKILLS[id] || { name: id, tags: [] };
            const tags = (s.tags && s.tags.length) ? '【' + s.tags.join('·') + '】' : '';
            return s.name + tags;
        }).join('　');
        return `${def.name}（${def.hp}血）\n${text}`;
    }
    // 给 root 下所有武将选项挂上提示（root 默认整个文档）
    function applyGeneralTooltips(root) {
        (root || document).querySelectorAll('.general-option').forEach(el => { el.title = generalOptionTitle(el.dataset.general); });
    }

    // 人人对战：按人数动态生成"玩家1..N 武将"选择区
    function renderPvpGeneralSelectors() {
        const input = document.getElementById('inputPvpPlayerCount');
        let count = parseInt(input ? input.value : 2) || 2;
        count = Math.min(4, Math.max(2, count));
        if (input) input.value = count;
        const container = document.getElementById('pvpGeneralList');
        if (!container) return;
        container.innerHTML = '';
        for (let i = 0; i < count; i++) {
            if (!pvpGenerals[i]) pvpGenerals[i] = '白板';
            const row = document.createElement('div');
            row.className = 'setup-row';
            const title = document.createElement('p');
            title.textContent = (gameMode === 'ai' ? `AI${i + 1}` : `玩家${i + 1}`) + ' 武将:';
            row.appendChild(title);
            const box = document.createElement('div');
            box.className = 'pvp-general-box';
            Object.keys(GENERALS).forEach(name => {
                const span = document.createElement('span');
                span.className = 'general-option pvp-general' + (pvpGenerals[i] === name ? ' selected' : '');
                span.dataset.general = name;
                span.textContent = `${GENERALS[name].name} (${hpText(GENERALS[name].hp)}血)`;
                span.addEventListener('click', () => {
                    pvpGenerals[i] = name;
                    box.querySelectorAll('.general-option').forEach(e => e.classList.remove('selected'));
                    span.classList.add('selected');
                });
                box.appendChild(span);
            });
            row.appendChild(box);
            container.appendChild(row);
        }
        pvpGenerals.length = count;
        applyGeneralTooltips(container);
    }

    function initGame(playerCount, myIdentity, mySeat, myGeneral) {
        gameEpoch++;   // 上一局遗留的延时回调全部作废
        if (fastSimMode) { _fastQueue.length = 0; }
        // 清理上一局可能残留的弹窗与日志（避免"上一局的东西出现在下一局"）
        document.querySelectorAll('.response-modal, .dying-modal').forEach(el => el.remove());
        const _logBox = document.getElementById('logArea'); if (_logBox) _logBox.innerHTML = '';
        pendingFlyBatches.length = 0; flyFlushScheduled = false; suppressPileFly = 0;
        players = []; deckPile = shuffleArray(buildDeck()); discardPile = hookDiscardPile([]);
        chainedPlayers = new Set(); animationLock = false; shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;
            pauseCount = 0; pausedCallbacks = []; huanwuLock = false; roundCounter = 0; extraTurnActive = false; resumeAfterExtra = -1; resumeAfterExtraPlayer = null;feiHuaDone = false;
        selectedIronChainTargets = []; discardSelectedCards = [];
        // 其它跨回合/跨局的临时状态：新开一局时一并清空
        pendingExtraTurnPlayer = null; lieSuppressNextDamage = false; lieNegateDeclined = null;
        currentShanAttacker = null; zhanYueDamagePool = 0;
        yaoYanFengCtx = null; selectedEffectiveName = null;
        qingShiBonus = false; aiDemoBusy = false;
        cuiZhuTriggeredThisTurn = new Map();
        flyQueue = []; _lastSkillFlash = { seat: -1, label: '', at: 0 };
        lastSnapSig = null;
        const createPlayer = (id, name, general, identity, isHuman) => {
            const def = generalDef(general);          // 血量、技能清单都从武将表读取
            const maxHp = def.hp;
            const startHp = (def.startHp !== undefined) ? def.startHp : maxHp;   // 武诸葛：4/7
            const p = { id, name, general, identity, hp: startHp, maxHp, skills: def.skills.slice(), hand: [], equipment: { weapon: null, armor: null, jia1: null, jian1: null, treasure: null }, judgeArea: [], isHuman, isAlive: true, discardSuitRecord: [], prepareHandCards: [], yinYang: '阳', kunYuCount: 0, wineBuff: false, cardsUsedCount: 0, dyingCount: 0, hasHuiTian: false, usedShenPei: false, willDie: false, wenlanCount: 0, starCount: 0, hpLossAccum: 0, qingShiNames: [], qingShiDisabled: false, usedZhiZhe: false, lastUsedType: null, forbidTypes: [], everInHand: [], wangSeDisabled: false, wangSeTransferId: null, quanKongTypes: [], quanKongDisabled: false, junTuAsked: false, junTuPending: false, junTuSubOff: false, junTuBonus: false, xianTuPlayers: [], ziJinMark: null, gainedNames: [], quanKongDiscarded: 0, flipped: false, flipCount: 0, usedXianShen: false, skipTurnOnce: false, panXingState: '阳', cancelNext: [], lieCharge: 2, damagedThisTurn: false, disabledSkills: [], longTengState: '阳', qingSongDisabled: false, jiJiaoUsedThisTurn: false, jiJiaoTotal: 0, _longTengDoneTurn: false, fengTianMark: null, skillVoidTurn: false, shenjinMissions: { ranLie: false, yanFeng: false, jueYan: false }, usedRanLie: false, usedYanFeng: false, usedJueYan: false, weiShuiMarks: 0, weiShuiUsedThisTurn: false, tuiBeiUsed: false, tuiBeiSkippedId: null, duoWeiUsedThisTurn: false, weiShuiTempGrant: null, chuiFengUsed: {}, touSongLastType: null, touSongLastName: null, touSongLastCard: null, touSongState: '昔', maxHpLock: null, chuiFengLastUsed: null, shenZhanUsedTurn: -1, shenHeState: '阳', shenHeSuits: {}, shenDuoFrom: null, shenTiLast: 0, shenTiZhanBonus: 0, shenTiOrder: [1,2,3,4,5,6,7,8], pingDingMarks: 0, usedYingBaThisTurn: false, usedHuiShiThisTurn: false, usedHuiShi2: false, tianYiAwakened: false, tianYiReady: false, zuoXingGranterId: null, zuoXingUsedNamesThisTurn: [], fuHaiDrawnThisTurn: 0, pingDingUsedCards: 0, zhengBaiBanPoints: [], zhengBaiDistFrom: null, zhengBaiDistTurn: -1, zhengBaiDistCount: 0, taoJinUsedThisTurn: false, taoJinFreeResponses: 0, taoJinShield: false, attackRangeBonus: 0, handLimitPenaltyNext: 0, handLimitPenaltyThisTurn: 0 };
            p.lanShiRecord = null; p.lanShiCount = 0; p.lanShiRecTurn = -1; p._siLieSeen = maxHp; p._lanShiBusy = false; p._fanTianBusy = false;
            p.yaoWuUsedThisTurn = 0; p._yaoWuPrepTurn = -1; p.yangWeiUsedThisTurn = false; p.damagePlusThisTurn = 0;
            if (hasSkill(p, 'rangXing')) { p.starCount = 7; }
            // 神庞统：体力上限永远是 1（鹍浴的设定，任何加体力上限的效果都无效）
            if (general === '鸾凤') { p.maxHp = 1; p.maxHpLock = 1; if (p.hp > 1) p.hp = 1; }
            return p;
        };
        if (gameMode === 'pvp') {
            // 人人对战：2-4 人全部由人类操作，武将按设置面板的选择逐位读取
            for (let i = 0; i < playerCount; i++) {
                const general = pvpGenerals[i] || '白板';
                players.push(createPlayer(i, `玩家${i + 1}`, general, '阵营' + (i + 1), true));
            }
        } else if (gameMode === 'ai') {
            // AI 对战：所有角色都是 AI，主视角跟随当前回合角色
            for (let i = 0; i < playerCount; i++) {
                const general = pvpGenerals[i] || '白板';
                players.push(createPlayer(i, `AI${i + 1}`, general, '阵营' + (i + 1), false));
            }
        } else {
            for (let i = 0; i < playerCount; i++) {
                const isHuman = (i === mySeat);
                let general = '白板'; let identity = '阵营一';
                if (isHuman) { general = myGeneral; identity = myIdentity; }
                else { const cfg = aiConfigs.find(c => c.seat === i); if (cfg) { general = cfg.general; identity = cfg.identity; } }
                players.push(createPlayer(i, isHuman ? '我' : `AI${i}`, general, identity, isHuman));
            }
        }
        // 给每个角色的手牌区/判定区挂上飞行特效（摸牌、弃牌时自动播放）
        players.forEach(p => { hookHand(p); hookJudgeArea(p); });
        players.forEach(p => { const n = hasSkill(p, 'SR') ? 7 : 4; for (let i = 0; i < n; i++) { const card = drawCard(); if (card) p.hand.push(card); } });
        const leBai = findSkillHolder('kuangCi');
        if (leBai) kuangCiInit(leBai);
        const leCao = findSkillHolder('fu');
        if (leCao) fuInit(leCao);
        // 小白：飞花 —— 游戏开始置入翠竹剑
        const xiaoBai = findSkillHolder('feiHua');
        if (xiaoBai) feiHuaInit(xiaoBai);
        // 祭风卧龙：禳星 —— 开局获得 7 枚星（场上可能有多名，逐个处理）
        players.forEach(p => { if (hasSkill(p, 'rangXing')) rangXingInit(p); });
        // 武诸葛：尽瘁 —— 开局手牌摸至 7 张
        players.forEach(p => { if (hasSkill(p, 'jinCui')) jinCuiInit(p); });
        // 權空：开局发牌不算"本回合获得"
        players.forEach(p => { p.gainedNames = []; });
        // 程浩志·狂化：开局强制跳过座位比自己小的角色的回合
        const khOwner = players.find(p => p && hasSkill(p, 'kuangHua'));
        if (khOwner) {
            players.forEach(p => { if (p.id < khOwner.id) p.skipTurnOnce = true; });
            log(`狂化：${khOwner.name} 位于 ${khOwner.id + 1} 号位，开局跳过前 ${khOwner.id} 名角色的回合`);
        }
        currentPlayerIndex = 0; currentPhase = '准备阶段'; fengQiPrepareFired = false; jinCuiPrepareFired = false; p409PrepareFired = false; xianShenPrepareFired = false; longTengPrepareFired = false; fengTianPrepareFired = false; tuiBeiFired = false; players.forEach(pp => { pp._tianDuPrepDone = false; pp.usedXiaoYaoThisTurn = false; pp._usedTrickNames = []; pp._hanMoUsedTricksThisTurn = []; pp._zuiMengOpt1FailedTurn = -1; pp._zhiJianPrepDone = false; pp._ziWenPrepDone = false; pp.geDingUsedThisTurn = false; pp.geDingName = null; pp.extraShaThisTurn = 0; pp._zuiMengActive = false; pp.usedYingBaThisTurn = false; pp.usedHuiShiThisTurn = false; pp.fuHaiDrawnThisTurn = 0; pp.pingDingUsedCards = 0; pp.zuoXingUsedNamesThisTurn = []; pp.zhengBaiBanPoints = []; pp.zhengBaiDistFrom = null; pp.zhengBaiDistTurn = -1; pp.zhengBaiDistCount = 0; pp.taoJinUsedThisTurn = false; pp.attackRangeBonus = 0; pp.handLimitPenaltyNext = 0; pp.handLimitPenaltyThisTurn = 0; pp.yaoWuUsedThisTurn = 0; pp._yaoWuPrepTurn = -1; pp.yangWeiUsedThisTurn = false; pp.damagePlusThisTurn = 0; });
        // 新开一局：重置回合计数与本回合的弃牌堆记录（神味/神杀/左侧面板用）
        turnCounter = 0;
        discardLogThisTurn = { names: {}, suits: {} };
        lastCardTargetIds = [];
        shenShaRunning = false;
        dyingModalActive = false;
        pendingModalQueue.length = 0;
        selectedHandCard = null; selectedTargetPlayer = null; gameStarted = true;
        // AI 对战倍速：只在 AI 对战模式生效并显示倍速按钮
        aiSpeedActive = (gameMode === 'ai');
        const _aiSpeedBtn = document.getElementById('btnAiSpeed');
        if (_aiSpeedBtn) { _aiSpeedBtn.style.display = aiSpeedActive ? '' : 'none'; _aiSpeedBtn.textContent = `倍速 ×${aiSpeedMultiplier}`; }
        setAiSpeed(aiSpeedMultiplier);
        document.getElementById('setupModal').style.display = 'none';
        log('游戏开始！' + (gameMode === 'pvp' ? '（人人对战）' : gameMode === 'ai' ? '（AI 对战）' : '（人机对战）'));
        // 起始玩家若被狂化跳过 / 背面朝上，则推进到下一位
        let startGuard = 0;
        while (players[currentPlayerIndex] && (players[currentPlayerIndex].skipTurnOnce || players[currentPlayerIndex].flipped) && startGuard++ < 20) {
            const sp = players[currentPlayerIndex];
            if (sp.skipTurnOnce) { sp.skipTurnOnce = false; log(`${sp.name} 的回合被跳过（狂化·开局）`); }
            if (sp.flipped) { sp.flipped = false; sp.flipCount = (sp.flipCount || 0) + 1; log(`${sp.name} 背面朝上，跳过回合并翻回正面`); }
            currentPlayerIndex = (currentPlayerIndex + 1) % players.length;
        }
        const firstPlayer = players[currentPlayerIndex];
        if (hasSkill(firstPlayer, 'luanSuo')) luanSuoSnapshot(firstPlayer);
        refreshUI();
        if (leBai) { gameSetTimeout(() => { triggerHuanWu(leBai).then(() => { gameSetTimeout(() => advanceToNextPhase(), 400); }); }, 600); }
        else { gameSetTimeout(() => advanceToNextPhase(), 500); }
    }

    // 从牌堆底摸一张（權空：因弃置两张而摸的牌从牌堆底摸）
    function drawCardFromBottom() {
        if (deckPile.length === 0) {
            if (discardPile.length === 0) return null;
            deckPile = stripPileHook(shuffleArray(discardPile));
            discardPile = hookDiscardPile([]);
            log('牌堆已重洗。');
        }
        const c = deckPile.shift(); updateDeckCount();
        if (c) c._fromDeck = true;
        return c;
    }

    // 權空：每因本技能弃置两张 → 从牌堆底摸一张
    function quanKongDiscardBonus(player) {
        if (!player) return;
        player.quanKongDiscarded = (player.quanKongDiscarded || 0) + 1;
        while (player.quanKongDiscarded >= 2) {
            player.quanKongDiscarded -= 2;
            const bonus = drawCardFromBottom();
            if (bonus) {
                player.hand.push(bonus);
                log(`權空：因此技能已弃置 2 张牌，从牌堆底摸一张（${bonus.name}）`);
            }
        }
    }

    function drawCard() {
        if (deckPile.length === 0) {
            if (discardPile.length === 0) return null;
            deckPile = stripPileHook(shuffleArray(discardPile));   // 洗回牌堆，去掉弃牌堆的飞行挂接
            discardPile = hookDiscardPile([]);
            log('牌堆已重洗。');
        }
        const c = deckPile.pop(); updateDeckCount();
        if (c) c._fromDeck = true;   // 标记：这张牌来自牌堆，进入手牌时播放 牌堆→角色 动画
        return c;
    }

    // 终局判定：全员阵亡（例如 AI 对决双方同归于尽）时结束对局，避免推进回合陷入死循环
    function checkGameOver() {
        if (!gameStarted) return true;
        const alive = players.filter(p => p && p.isAlive);
        // 单挑测试规则：只剩 1 人存活（或全灭）即结束，并广播 soloEnd 事件
        if (soloEndRule && alive.length <= 1) {
            gameStarted = false;
            animationLock = false;
            pendingModalQueue.length = 0;
            selectedHandCard = null; selectedTargetPlayer = null;
            const winner = alive[0] || null;
            log(winner ? `游戏结束：${winner.name}（${winner.general}）获胜` : '游戏结束：平局（全员阵亡）');
            try { io.emit({ t: 'soloEnd', winnerSeat: winner ? winner.id : -1, winnerGeneral: winner ? winner.general : null }); } catch (e) {}
            refreshUI();
            return true;
        }
        if (alive.length > 0) return false;
        gameStarted = false;
        animationLock = false;
        pendingModalQueue.length = 0;
        selectedHandCard = null; selectedTargetPlayer = null;
        log('游戏结束：平局（全员阵亡）');
        try { if (soloEndRule) io.emit({ t: 'soloEnd', winnerSeat: -1, winnerGeneral: null }); } catch (e) {}
        refreshUI();
        return true;
    }

    // 查找【翠竹剑】当前位置（在某人的武器栏 或 弃牌堆）
    function findCuiZhuJianSource() {
        const holder = players.find(p => p.equipment.weapon && p.equipment.weapon.name === '翠竹剑' && p.isAlive);
        if (holder) return { type: 'equip', holder };
        const di = discardPile.findIndex(c => c.name === '翠竹剑');
        if (di !== -1) return { type: 'discard', idx: di };
        return null;
    }
    // 翠竹剑离开小白装备区时，小白获得 1 点护甲
    function cuiZhuOnLeaveEquip(owner) {
        if (!owner || !hasSkill(owner, 'feiHua')) return;
        owner.armor = (owner.armor || 0) + 1;
        log(`翠竹剑离开 ${owner.name} 的装备区，${owner.name} 获得 1 点护甲（当前 ${owner.armor}）`);
    }
    // 飞花式移动一次翠竹剑（AI 目标逻辑：剑在小白自己装备区→敌人，否则→小白自己）
    function moveCuiZhuJianByFeiHua(xb, jianSource) {
        return new Promise(resolve => {
            const pickTarget = () => new Promise(res => {
                if (xb.isHuman) {
                    const others = players.filter(p => p.isAlive);
                    requestHumanChoice('飞花：选择一名角色置入翠竹剑（可自己）', others.map(p => ({ label: p.name + (p.id === xb.id ? '（自己）' : '') + (jianSource.type === 'equip' && p.id === jianSource.holder.id ? '（当前持有）' : ''), value: p }))).then(v => res(v || null));
                } else {
                    // AI：翠竹剑在小白的装备区（自己手里）→ 送给敌人；否则拿回给自己
                    let _feiPick = xb;
                    if (jianSource.type === 'equip' && jianSource.holder.id === xb.id) {
                        const _foe = aiBestEnemy(xb, p => p.id !== xb.id);
                        if (_foe) _feiPick = _foe;
                    }
                    res(_feiPick);
                }
            });
            pickTarget().then(async t => {
                if (t) {
                    if (gameMode === 'ai' && !xb.isHuman) {
                        aiDemoBusy = true;
                        const _alive = players.filter(p => p.isAlive);
                        const _lbl = p => p.name + (p.id === xb.id ? '（自己）' : '');
                        await aiDemoChoice('飞花：选择一名角色置入【翠竹剑】', _alive.map(_lbl), _lbl(t)).catch(() => {});
                        aiDemoBusy = false;
                    }
                    // 取出来源的那把翠竹剑对象
                    let jianObj = null;
                    if (jianSource.type === 'equip') {
                        jianObj = jianSource.holder.equipment.weapon;
                        if (jianSource.holder.id !== t.id) cuiZhuOnLeaveEquip(jianSource.holder);
                        jianSource.holder.equipment.weapon = null;
                    } else {
                        jianObj = discardPile.splice(jianSource.idx, 1)[0];
                    }
                    // 目标已有武器（非翠竹剑）→ 弃置
                    if (t.equipment.weapon && t.equipment.weapon.name !== '翠竹剑') { discardPile.push(t.equipment.weapon); recordDiscard(t, t.equipment.weapon); }
                    // 把原对象赋给目标（不创建新的）
                    t.equipment.weapon = jianObj || createCuiZhuJian();
                    log(`飞花：将【翠竹剑】置入 ${t.name} 的装备区`);
                    // 失去翠竹剑的旧主人是小白 → 摸两张
                    if (jianSource.type === 'equip' && hasSkill(jianSource.holder, 'feiHua') && jianSource.holder.id !== t.id) {
                        for (let k = 0; k < 2; k++) { const cc = drawCard(); if (cc) jianSource.holder.hand.push(cc); }
                        log(`小白失去【翠竹剑】，摸两张牌`);
                    }
                    // 更换主人：旧主人（若有）和新主人各加竹
                    if (jianSource.type === 'equip' && jianSource.holder.id !== t.id) {
                        jianSource.holder.judgeArea.push(createZhu());
                        t.judgeArea.push(createZhu());
                        log(`飞花：${jianSource.holder.name} 和 ${t.name} 各获得一张【竹】`);
                    }
                    refreshUI();
                }
                resolve();
            });
        });
    }
    function advanceToNextPhase() {
        if (!gameStarted) return;
        if (checkGameOver()) return;
        let _aliveGuard = 0;
        while (players[currentPlayerIndex] && !players[currentPlayerIndex].isAlive && _aliveGuard++ < players.length) currentPlayerIndex = (currentPlayerIndex + 1) % players.length;
        if (!players[currentPlayerIndex] || !players[currentPlayerIndex].isAlive) { checkGameOver(); return; }
        const phaseIndex = PHASES.indexOf(currentPhase);
        const _swkP = players[currentPlayerIndex];
        // 孙悟空·金睛：准备阶段选择一项，结束阶段执行另一项
        if (currentPhase === '准备阶段' && _swkP && _swkP.isAlive && hasSkill(_swkP, 'jinJing') && _swkP._jinJingPrepKey !== turnCounter) {
            _swkP._jinJingPrepKey = turnCounter;
            const _jjDo = (v) => {
                const choice = v === 2 ? 2 : 1;
                _swkP._jinJingChoice = choice;
                if (choice === 1) { const X0 = jinJingFieldCards().length; for (let i = 0; i < X0; i++) { const c = drawCard(); if (c) _swkP.hand.push(c); } log(`金睛：${_swkP.name} 摸 ${X0} 张牌`); }
                else { const n = jinJingDiscardShown(); log(`金睛：${_swkP.name} 弃置了场上 ${n} 张展示过的牌`); }
                refreshUI();
                gameSetTimeout(() => advanceToNextPhase(), 300);
            };
            if (_swkP.isHuman) {
                requestHumanChoice('金睛：准备阶段选择一项（结束阶段执行另一项）', [{ label: `1. 摸${jinJingFieldCards().length}张牌`, value: 1 }, { label: '2. 弃置场上所有展示过的牌', value: 2 }], _swkP).then(v => _jjDo(v));
            } else {
                const _jjPick = io.rng() < 0.5 ? 1 : 2;
                if (gameMode === 'ai') {
                    const _jjOpts = [`1. 摸${jinJingFieldCards().length}张牌`, '2. 弃置场上所有展示过的牌'];
                    aiDemoBusy = true;
                    aiDemoChoice('金睛：准备阶段选择一项（结束阶段执行另一项）', _jjOpts, _jjOpts[_jjPick - 1]).catch(() => {}).then(() => { aiDemoBusy = false; _jjDo(_jjPick); });
                } else _jjDo(_jjPick);
            }
            return;
        }
        if (phaseIndex < PHASES.length - 1) {
            // 天翊（觉醒技）：准备阶段，若全场存活角色本局都受到过伤害则觉醒
            if (currentPhase === '准备阶段') {
                // 孙悟空·闹天：准备阶段开始前，可发动（限定技）
                const _swkActP = players[currentPlayerIndex];
                if (_swkActP && _swkActP.isAlive && hasSkill(_swkActP, 'naoTian') && !_swkActP.naoTianUsed && _swkActP._naoTianAskedTurn !== turnCounter) {
                    _swkActP._naoTianAskedTurn = turnCounter;
                    if (_swkActP.isHuman) {
                        requestHumanChoice('闹天（限定技）：是否发动？', [{ label: '发动', value: true }, { label: '不发动', value: false }], _swkActP).then(v => { if (v) naoTianActivate(_swkActP); gameSetTimeout(() => advanceToNextPhase(), 300); });
                    } else if (gameMode === 'ai') {
                        aiDemoBusy = true;
                        aiDemoChoice('闹天（限定技）：是否发动？', ['发动', '不发动'], '发动').catch(() => {}).then(() => { aiDemoBusy = false; naoTianActivate(_swkActP); gameSetTimeout(() => advanceToNextPhase(), 300); });
                    } else { naoTianActivate(_swkActP); gameSetTimeout(() => advanceToNextPhase(), 300); }
                    return;
                }
                // 揽士：回合开始时记录手牌数、重置本回合发动次数
                players.forEach(p => { if (p && p.isAlive && hasSkill(p, 'lanShi') && p.lanShiRecTurn !== turnCounter) { p.lanShiRecord = p.hand.length; p.lanShiCount = 0; p.lanShiRecTurn = turnCounter; } });
                const _tyCur = players[currentPlayerIndex];
                // 涛进选项 3：上回合被指定的角色，本回合手牌上限 -X
                if (_tyCur && _tyCur.isAlive && _tyCur.handLimitPenaltyNext) {
                    _tyCur.handLimitPenaltyThisTurn = _tyCur.handLimitPenaltyNext;
                    _tyCur.handLimitPenaltyNext = 0;
                    log(`涛进：${_tyCur.name} 本回合手牌上限 -${_tyCur.handLimitPenaltyThisTurn}`);
                    refreshUI();
                }
                if (_tyCur && _tyCur.isAlive && hasSkill(_tyCur, 'tianYi') && !_tyCur.tianYiAwakened && (tianYiConditionMet() || _tyCur.tianYiReady)) {
                    tianYiAwaken(_tyCur).then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 飞花：小白的准备阶段
        if (currentPhase === '准备阶段' && !feiHuaDone) {
	    console.log('飞花检查', currentPhase, feiHuaDone, players[currentPlayerIndex].general);
            const xb = players[currentPlayerIndex];
            if (xb && hasSkill(xb, 'feiHua') && xb.isAlive) {
                // 找翠竹剑当前位置：某人武器栏 或 弃牌堆
                let jianSource = null;   // {type:'equip', holder} 或 {type:'discard'}
                const holder = players.find(p => p.equipment.weapon && p.equipment.weapon.name === '翠竹剑' && p.isAlive);
                if (holder) { jianSource = { type: 'equip', holder }; }
                else {
                    const di = discardPile.findIndex(c => c.name === '翠竹剑');
                    if (di !== -1) { jianSource = { type: 'discard', idx: di }; }
                }
                if (jianSource) {
                    feiHuaDone = true;
                    moveCuiZhuJianByFeiHua(xb, jianSource).then(() => gameSetTimeout(() => advanceToNextPhase(), 400));
                    return;
                }
            }
        }
            // 尽瘁：准备阶段（体力调整 + 观看重排牌堆顶）
            if (currentPhase === '准备阶段') {
                const jcReady = players[currentPlayerIndex];
                if (jcReady && jcReady.isAlive && hasSkill(jcReady, 'jinCui') && !jinCuiPrepareFired) {
                    jinCuiPrepareFired = true;
                    jinCuiPrepare(jcReady).then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 409：君途生效 + 子衿献图（准备阶段）
            if (currentPhase === '准备阶段') {
                const p409 = players[currentPlayerIndex];
                if (p409 && p409.isAlive && hasSkill(p409, 'ziJin') && !p409PrepareFired) {
                    p409PrepareFired = true;
                    // 加个兜底：即使献图流程出错，也不会让回合卡在准备阶段
                    p409Prepare(p409)
                        .then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); })
                        .catch(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 神夺：其他角色的准备阶段，异沈烬获得其两张牌（结束阶段归还）
            if (currentPhase === '准备阶段') {
                const sdCur = players[currentPlayerIndex];
                const sdOwner = players.find(p => p && p.isAlive && hasSkill(p, 'shenDuo'));
                if (sdOwner && sdCur && sdCur.isAlive && sdCur.id !== sdOwner.id && !sdOwner._shenDuoPrepDone) {
                    sdOwner._shenDuoPrepDone = true;
                    shenDuoPrepare(sdOwner, sdCur);
                }
            }
            // 推碑：一名角色的回合开始前（狸逝冥限定技）
            if (currentPhase === '准备阶段' && !tuiBeiFired) {
                const tbCur = players[currentPlayerIndex];
                const tbOwner = players.find(p => p && p.isAlive && hasSkill(p, 'tuiBei'));
                if (tbOwner && tbCur && tbCur.isAlive && tbCur.id !== tbOwner.id && !tbOwner.tuiBeiUsed) {
                    tuiBeiFired = true;
                    tuiBeiTry(tbCur).then(used => {
                        if (used) {
                            tbCur.skipTurnOnce = true;
                            log(`推碑：${tbCur.name} 的回合被跳过`);
                            refreshUI();
                            endTurn();
                        } else {
                            gameSetTimeout(() => advanceToNextPhase(), 200);
                        }
                    });
                    return;
                }
            }
            // 仇志：准备阶段（妖沈烬获得三个使命技）
            if (currentPhase === '准备阶段') {
                const sj = players[currentPlayerIndex];
                if (sj && sj.isAlive && hasSkill(sj, 'chouZhi') && !sj._shenJinPrepDone) {                    sj._shenJinPrepDone = true;   // 防止重复触发导致死循环
                    shenJinPrepare(sj);
                    gameSetTimeout(() => advanceToNextPhase(), 300);
                    return;
                }
            }
            // 封天：其他角色的回合开始时
            if (currentPhase === '准备阶段' && !fengTianPrepareFired) {
                const ftCur = players[currentPlayerIndex];
                const ftOwner = players.find(p => p && p.isAlive && hasSkill(p, 'fengTian'));
                if (ftOwner && ftCur && ftCur.isAlive && ftCur.id !== ftOwner.id) {
                    fengTianPrepareFired = true;
                    fengTianOnTurnStart(ftCur).then(() => gameSetTimeout(() => advanceToNextPhase(), 300));
                    return;
                }
            }
            // 龙腾：每个准备阶段都发动（包括其他角色的准备阶段）
            if (currentPhase === '准备阶段' && !longTengPrepareFired) {
                const ltOwner = players.find(p => p && p.isAlive && hasSkill(p, 'longTeng'));
                if (ltOwner) {
                    longTengPrepareFired = true;
                    const cur = players[currentPlayerIndex];
                    longTengTrigger(ltOwner, (cur && cur.id === ltOwner.id) ? '自己的准备阶段' : `${cur ? cur.name : ''}的准备阶段`);
                    gameSetTimeout(() => advanceToNextPhase(), 400);
                    return;
                }
            }
            // 献身：其他角色的准备阶段（限定技，翻面次数≥3）
            if (currentPhase === '准备阶段' && !xianShenPrepareFired) {
                const xsCur = players[currentPlayerIndex];
                const owner = players.find(p => p && p.isAlive && hasSkill(p, 'xianShen')
                    && p.id !== (xsCur ? xsCur.id : -1) && !p.usedXianShen && (p.flipCount || 0) >= 3);
                if (owner) {
                    xianShenPrepareFired = true;
                    xianShenTry(xsCur)
                        .then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); })
                        .catch(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 自問：准备阶段
            if (currentPhase === '准备阶段') {
                const zwReady = players[currentPlayerIndex];
                if (zwReady && zwReady.isAlive && hasSkill(zwReady, 'ziWen') && !zwReady._ziWenPrepDone) {
                    zwReady._ziWenPrepDone = true;
                    ziWenTrigger(zwReady, '准备阶段').then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 质检：准备阶段摸 X 张、出杀次数 +X
            if (currentPhase === '准备阶段') {
                const zjReady = players[currentPlayerIndex];
                if (zjReady && zjReady.isAlive && hasSkill(zjReady, 'zhiJian') && !zjReady._zhiJianPrepDone) {
                    zjReady._zhiJianPrepDone = true;
                    zhiJianTrigger(zjReady, '准备阶段').then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 天妒：准备阶段随机摸 1~3 张
            if (currentPhase === '准备阶段') {
                const tdReady = players[currentPlayerIndex];
                if (tdReady && tdReady.isAlive && hasSkill(tdReady, 'tianDu') && !tdReady._tianDuPrepDone) {
                    tdReady._tianDuPrepDone = true;
                    tianDuDraw(tdReady, '准备阶段').then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 风起：准备阶段（视为使用一张普通锦囊）
            if (currentPhase === '准备阶段') {
                const fqReady = players[currentPlayerIndex];
                if (fqReady && fqReady.isAlive && hasSkill(fqReady, 'fengQi') && !fengQiPrepareFired) {
                    fengQiPrepareFired = true;
                    fengQiTrigger(fqReady, '准备阶段').then(() => { gameSetTimeout(() => advanceToNextPhase(), 300); });
                    return;
                }
            }
            // 耀武：任意角色的回合开始阶段（每回合一次）
            if (currentPhase === '准备阶段') {
                const ywCur = players[currentPlayerIndex];
                const ywOwner = players.find(p => p && p.isAlive && hasSkill(p, 'yaoWu') && p._yaoWuPrepTurn !== turnCounter);
                if (ywOwner && ywCur && ywCur.isAlive && yaoWuCanUse(ywOwner)) {
                    ywOwner._yaoWuPrepTurn = turnCounter;
                    yaoWuTurnStart(ywOwner).then(used => {
                        if (used) refreshUI();
                        gameSetTimeout(() => advanceToNextPhase(), 300);
                    });
                    return;
                }
            }
            const _prevPhaseBeforeChange = currentPhase;
            currentPhase = PHASES[phaseIndex + 1];
            // 阶段变化立刻广播（否则客户端要等心跳才知道，界面滞后 → 点击被阶段校验拒绝）
            io.emit({ t: 'phase', phase: currentPhase, seat: currentPlayerIndex });
            // 孙悟空·铜头：出牌阶段结束时弃置带标记的手牌并失去等量体力
            if (_prevPhaseBeforeChange === '出牌阶段') {
                const _ttP = players[currentPlayerIndex];
                if (_ttP && _ttP.isAlive && hasSkill(_ttP, 'tongTou')) tongTouEndPlay(_ttP);
            }

            if (currentPhase === '出牌阶段') {
                shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;
                const ph = players[currentPlayerIndex];
                if (ph) {
                    ph.cuiZhuTriggeredThisTurn = false;
                    ph.qingShiNames = []; ph.qingShiDisabled = false;          // 情势：每种牌名每回合限一次
                    ph.hand.forEach(c => { c._zhiZheLocked = false; });         // 智哲复制牌解除本回合锁定
                }
            }
            if (currentPhase === '弃牌阶段' && hasSkill(players[currentPlayerIndex], 'forbidDiscard')) currentPhase = '结束阶段';
            // 程浩志·鼠掘：出牌阶段结束（未满血时摸牌、上限调整、跳过弃牌并翻面）
            if (currentPhase === '弃牌阶段') {
                const sjp = players[currentPlayerIndex];
                if (sjp && sjp.isAlive && hasSkill(sjp, 'shuJue') && sjp.hp < sjp.maxHp) {
                    shuJueOnPlayEnd(sjp);
                    currentPhase = '结束阶段';
                }
            }
            enterPhaseActions();
        }
    }

    // 进入阶段后的实际动作（孙悟空·闹天在阶段开始时先执行一个未选择过的选项）
    function enterPhaseActions() {
        const _swkPlayer = players[currentPlayerIndex];
        if (_swkPlayer && _swkPlayer.isAlive && hasSkill(_swkPlayer, 'naoTian') && _swkPlayer._naoTianActive
            && ['判定阶段', '摸牌阶段', '出牌阶段', '弃牌阶段', '结束阶段'].indexOf(currentPhase) !== -1) {
            const _swkKey = turnCounter + ':' + currentPhase;
            if (_swkPlayer._naoTianPhaseKey !== _swkKey) {
                _swkPlayer._naoTianPhaseKey = _swkKey;
                naoTianPhaseStep(_swkPlayer).then(() => { if (gameStarted) gameSetTimeout(() => enterPhaseActions(), 300); });
                return;
            }
        }
        discardSelectedCards = [];
        refreshUI();
        if (currentPhase === '判定阶段') {
            const player = players[currentPlayerIndex];
            const judgeable = player.judgeArea.filter(c => c.name === '闪电' || c.name === '乐不思蜀' || c.name === '兵粮寸断');
            if (judgeable.length > 0) { doJudge(player); } else { gameSetTimeout(() => advanceToNextPhase(), 500); }
        } else if (currentPhase === '摸牌阶段') {
            const player = players[currentPlayerIndex];
            // 封天：本回合首次摸牌 → 视为对其使用【杀】
            if (player.fengTianMark) fengTianCheck(player, 'draw');
            if (mingHongCancel(player, 'draw')) {
                gameSetTimeout(() => advanceToNextPhase(), 500);
            } else {
                if (hasSkill(player, 'jiQiao')) jiQiaoDrawTricks(player);
                const drawCount = hasSkill(player, 'SR') ? 3 : 2;
                for (let i = 0; i < drawCount; i++) { const cc = drawCard(); if (cc) player.hand.push(cc); }
                log(`${player.name} 摸了${drawCount}张牌`); refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500);
            }
        } else if (currentPhase === '出牌阶段') {
            const player = players[currentPlayerIndex];
            // 令：醉夢（其他角色的出牌阶段开始时）
            try { zuiMengOnPlayPhaseStart(player); } catch (e) { console.error('[zuiMeng]', e); }
            if (!player.isHuman) gameSetTimeout(() => aiPlayPhase(player), 1000);
        } else if (currentPhase === '弃牌阶段') {
            const player = players[currentPlayerIndex];
            const needDiscard = Math.max(0, countHandForLimit(player) - getHandLimit(player));
            if (!player.isHuman) { aiDiscardPhase(player); gameSetTimeout(() => advanceToNextPhase(), 1000); }
            else if (needDiscard === 0) {
                // 人类且无需弃牌（例如祭风卧龙手牌上限为∞）→ 自动进入结束阶段，避免停在弃牌阶段
                refreshUI();
                gameSetTimeout(() => advanceToNextPhase(), 600);
            }
        } else if (currentPhase === '结束阶段') {
            enterEndPhase();
        }
    }

    // 进入结束阶段的统一入口：所有"进入结束阶段"的路径都必须走这里，风起才会稳定触发
    function enterEndPhase() {
        currentPhase = '结束阶段';
        io.emit({ t: 'phase', phase: currentPhase, seat: currentPlayerIndex });
        refreshUI();
        const fp = players[currentPlayerIndex];
        // 孙悟空·闹天：结束阶段也要执行一个未选择过的选项（否则五个选项一回合跑不完）
        if (fp && fp.isAlive && hasSkill(fp, 'naoTian') && fp._naoTianActive) {
            const _swkEndKey = turnCounter + ':结束阶段';
            if (fp._naoTianPhaseKey !== _swkEndKey) {
                fp._naoTianPhaseKey = _swkEndKey;
                naoTianPhaseStep(fp).then(() => { if (gameStarted) gameSetTimeout(() => enterEndPhase(), 300); });
                return;
            }
        }
        // 孙悟空·金睛：结束阶段执行准备阶段未选择的另一项
        if (fp && fp.isAlive && hasSkill(fp, 'jinJing') && fp._jinJingEndKey !== turnCounter && fp._jinJingChoice) {
            fp._jinJingEndKey = turnCounter;
            const _jjOther = fp._jinJingChoice === 1 ? 2 : 1;
            if (_jjOther === 1) { const X = jinJingFieldCards().length; for (let i = 0; i < X; i++) { const c = drawCard(); if (c) fp.hand.push(c); } log(`金睛：${fp.name} 摸 ${X} 张牌`); }
            else { const n = jinJingDiscardShown(); log(`金睛：${fp.name} 弃置了场上 ${n} 张展示过的牌`); }
            fp._jinJingChoice = 0;
            refreshUI();
        }
        // 结束阶段：风起（自己）→ 狂化（别人距离1）→ 结束回合
        const afterEndPhaseSkills = () => {
            // 质检：结束阶段
            zhiJianTrigger(fp, '结束阶段');
            // 自問：结束阶段
            ziWenTrigger(fp, '结束阶段');
            // 结束阶段的遗计也走调用（这是自然节点，不会打断别的结算）
            yiJi(fp, '结束阶段')
                .then(() => xiaoYaoExtraTurnHook(fp))   // 令：逍遙（别人回合结束时可能获得额外回合）
                .then(() => kuangHuaOnTurnEnd(fp))
                .then(() => panXingOnTurnEnd(fp))
                .then(() => { players.forEach(p => { if (hasSkill(p, 'boLie')) boLieCharge(p); }); })
                .then(() => {
                    // 仇志：结束阶段（妖沈烬失去使命技并受到未完成数的火焰伤害）
                    if (fp && fp.isAlive && hasSkill(fp, 'chouZhi')) shenJinEndPhase(fp);
                    // 异沈烬：神味 + 神夺归还
                    if (fp && fp.isAlive && hasSkill(fp, 'shenWei')) shenWeiEndPhase(fp);
                    const sdOwner2 = players.find(p => p && p.isAlive && hasSkill(p, 'shenDuo'));
                    if (sdOwner2 && sdOwner2.shenDuoFrom !== null && sdOwner2.shenDuoFrom !== undefined) shenDuoEndPhase(sdOwner2);
                })
                .then(() => endTurn());
        };
        if (fp && fp.isAlive && hasSkill(fp, 'fengQi')) {
            gameSetTimeout(() => { fengQiTrigger(fp, '结束阶段').then(afterEndPhaseSkills); }, 300);
        } else {
            gameSetTimeout(afterEndPhaseSkills, 400);
        }
    }

    function doJudge(player) {
        const idx = player.judgeArea.findIndex(c => c.name === '闪电' || c.name === '乐不思蜀' || c.name === '兵粮寸断');
        if (idx === -1) { refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500); return; }
        const judgeCard = player.judgeArea.splice(idx, 1)[0];
        if (judgeCard.name === '闪电') {
            askWuxie('闪电', player, null, 'neutral').then(negated => {
                if (negated) { log(`闪电被无懈可击，转移给下家`); transferLightning(player, judgeCard); clearFuAfterJudge(judgeCard); refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500); return; }
                const result = drawCard();
                if (!result) { advanceToNextPhase(); return; }
                discardPile.push(result); recordDiscard(player, result);
                log(`${player.name} 判定闪电，结果为 ${result.suit}${result.point} ${result.name}`);
                afterJudgeHook(player);   // 天妒：判定后
                const judgeResultEl = document.createElement('div'); judgeResultEl.className = 'judge-result';
                judgeResultEl.textContent = `闪电判定: ${result.suit}${result.point} ${result.name}`;
                showJudgeCardFx(result);
                document.body.appendChild(judgeResultEl); setTimeout(() => judgeResultEl.remove(), 1500);
                if (result.suit === '♠' && ['2','3','4','5','6','7','8','9'].includes(result.point)) { log(`闪电命中！`); discardPile.push(judgeCard); doDamage(player, 3, 'thunder'); }
                else { log(`闪电未命中，转移给下家`); transferLightning(player, judgeCard); }
                clearFuAfterJudge(judgeCard);
                refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500);
            });
            return;
        }
        askWuxie(judgeCard.name, player, null, 'negative').then(negated => {
            if (negated) { log(`${judgeCard.name}被无懈可击，直接进入弃牌堆`); discardPile.push(judgeCard); clearFuAfterJudge(judgeCard); refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500); return; }
            const result = drawCard();
            if (!result) { advanceToNextPhase(); return; }
            discardPile.push(result); recordDiscard(player, result);
            log(`${player.name} 判定${judgeCard.name}，结果为 ${result.suit}${result.point} ${result.name}`);
            afterJudgeHook(player);   // 天妒：判定后
            const judgeResultEl = document.createElement('div'); judgeResultEl.className = 'judge-result';
            judgeResultEl.textContent = `${judgeCard.name}判定: ${result.suit}${result.point} ${result.name}`;
            showJudgeCardFx(result);
            document.body.appendChild(judgeResultEl); setTimeout(() => judgeResultEl.remove(), 1500);
            if (judgeCard.name === '乐不思蜀') {
                if (result.suit !== '♥') { log(`${player.name} 跳过出牌阶段`); clearFuAfterJudge(judgeCard); refreshUI(); gameSetTimeout(() => { currentPhase = '判定阶段'; advanceToNextPhase(); }, 500); return; }
                else log(`${player.name} 乐不思蜀判定通过`);
            } else if (judgeCard.name === '兵粮寸断') {
                if (result.suit !== '♣') { log(`${player.name} 跳过摸牌阶段`); clearFuAfterJudge(judgeCard); refreshUI(); gameSetTimeout(() => { currentPhase = '摸牌阶段'; advanceToNextPhase(); }, 500); return; }
                else log(`${player.name} 兵粮寸断判定通过`);
            }
            clearFuAfterJudge(judgeCard);
            refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500);
        });
    }

    function transferLightning(fromPlayer, lightningCard) {
        const n = players.length;
        for (let step = 1; step <= n; step++) {
            const idx = (fromPlayer.id + step) % n;
            const p = players[idx];
            if (!p.isAlive || p.id === fromPlayer.id) continue;
            if (judgeHasCard(p, '闪电')) continue;   // 判定区已有闪电则跳过
            p.judgeArea.push(lightningCard); log(`闪电转移到 ${p.name} 的判定区`); return;
        }
        discardPile.push(lightningCard);
    }

    // 判定区：同名延时锦囊最多一张
    function judgeHasCard(target, name) {
        return !!(target && target.judgeArea && target.judgeArea.some(c => c.name === name));
    }

    // 赋牌进入判定区：暂不还原牌名（判定结束才变回原牌名）
    function keepFuForJudge(card) {
        if (!card) return;
        if (card.isFu && card.fu) {
            card._judgeFuName = card.fu;
            card._judgeOrigName = card._origName || card.name;
        } else if (card._wasFu && card._lastFu) {
            card._judgeFuName = card._lastFu;
            card._judgeOrigName = card._lastOrig || card.name;
        }
    }

    // 判定结束：赋牌变回原牌名
    function clearFuAfterJudge(card) {
        if (!card || !card._judgeFuName) return;
        log(`赋：【${card._judgeFuName}】判定结束，变回原牌名【${card._judgeOrigName || card.name}】`);
        card._judgeFuName = null;
        card._judgeOrigName = null;
        card.isFu = false;
        card.fu = null;
    }

    function endTurn() {
        if (!gameStarted) return;
        if (checkGameOver()) return;
        turnCounter++;   // 回合计数 +1（"只持续一回合"的道具/技能据此到期）
        // 搏烈封印：只在"被封印者自己的回合"结束时解除
        const endingPlayer = players[currentPlayerIndex];
        if (endingPlayer && endingPlayer.disabledSkills && endingPlayer.disabledSkills.length && endingPlayer.disabledExpireOnOwnTurnEnd) {
            log(`搏烈：${endingPlayer.name} 的技能封印到期，恢复正常`);
            endingPlayer.disabledSkills = [];
            endingPlayer.disabledExpireOnOwnTurnEnd = false;
        }
        // 据陲：回合限制到期（本回合不能使用的牌类别清空），连招记录也重置
        players.forEach(p => {
            p.forbidTypes = []; p.lastUsedType = null;
            // 409：望色/權空/君途/子衿 的每回合状态（wangSeTransferId 只在用掉或死亡时清）
            p.wangSeDisabled = false;
            p.quanKongTypes = []; p.quanKongDisabled = false;
            p.junTuAsked = false; p.junTuSubOff = false; p.junTuBonus = false;
            p.xianTuPlayers = [];
            p.ziJinMark = null;
            p.gainedNames = [];
            p.everInHand = p.hand.slice();   // 權空：新回合开始时，手牌视为"本回合曾持有"
            p.damagedThisTurn = false;       // 搏烈蓄力判定
            p.jiJiaoUsedThisTurn = false;    // 极剿每回合限一次
            p.qingSongDisabled = false;      // 清颂失效"一回合"
            p._longTengDoneTurn = false;     // 龙腾准备阶段标记
            p._shenJinPrepDone = false;      // 仇志准备阶段标记
            p.usedRanLie = false; p.usedYanFeng = false; p.usedJueYan = false;   // 妖沈烬：使命技每回合限一次
            p.yaoWuUsedThisTurn = 0; p._yaoWuPrepTurn = -1; p.yangWeiUsedThisTurn = false; p.damagePlusThisTurn = 0;   // SR华雄：每回合状态
            p.duoWeiUsedThisTurn = false;    // 夺位每回合限一次
            p.weiShuiUsedThisTurn = false;   // 渭水每回合限一次
            p.chuiFengUsed = {}; p._aiChuiFengTries = 0; // 吹锋：每回合每牌名限一次
            // 异沈烬：回合重置
            p.shenHeState = '阳'; p.shenHeSuits = {};
            p.shenZhanUsedTurn = -1;
            p.shenTiZhanBonus = 0;
            p._shenDuoPrepDone = false;
            // 夺位授予的【渭水】只持续一回合（本回合结束即失效）
            if (p.weiShuiTempGrant !== null && p.weiShuiTempGrant !== undefined && turnCounter > p.weiShuiTempGrant) {
                if (p.skills && p.skills.indexOf('weiShui') !== -1 && p.general !== '狸逝冥') {
                    p.skills = p.skills.filter(id => id !== 'weiShui');
                    log(`夺位：${p.name} 的【渭水】已失效（只持续一回合）`);
                }
                p.weiShuiTempGrant = null;
            }
            p.fengTianMark = null;           // 封天：持续到本回合结束
            p.skillVoidTurn = false;         // 封天：技能失效到本回合结束
            // 戴维：征拜的点数禁令与距离+1 标记随回合结束到期；涛进每回合限一次
            p.zhengBaiBanPoints = [];
            p.zhengBaiDistFrom = null;
            p.zhengBaiDistTurn = -1;
            p.zhengBaiDistCount = 0;
            p.taoJinUsedThisTurn = false;
            p.attackRangeBonus = 0;
            p.handLimitPenaltyThisTurn = 0;
            p.huanwuRecent = [];   // 奂舞：跨回合的记录清空，避免上回合的残留牌影响配对
        });
        // 异沈烬：回合结束清空"本回合进弃牌堆"的记录（神味/神杀用）
        discardLogThisTurn = { names: {}, suits: {} };
        lastCardTargetIds = [];
        // 若当前是额外回合结束，恢复原流程
        if (extraTurnActive) {
            extraTurnActive = false;
            log(`额外回合结束，恢复原回合流程`);
            // 恢复原流程：优先按"记录的角色对象"定位（额外回合里可能发生过座位交换，索引会变）
            let nextIdx = resumeAfterExtra;
            if (resumeAfterExtraPlayer) {
                const ri = players.indexOf(resumeAfterExtraPlayer);
                if (ri !== -1) nextIdx = ri;
            }
            resumeAfterExtraPlayer = null;
            resumeAfterExtra = -1;
            currentPlayerIndex = nextIdx;
            while (players[currentPlayerIndex] && !players[currentPlayerIndex].isAlive) currentPlayerIndex = (currentPlayerIndex + 1) % players.length;
            const aliveSorted = players.filter(p => p.isAlive).map(p => p.id).sort((a,b)=>a-b);
            if (aliveSorted.length > 0 && players[currentPlayerIndex].id === aliveSorted[0]) {
                roundCounter++;
                log(`—— 第 ${roundCounter + 1} 轮开始 ——`);
                const jxdDie = players.find(p => hasSkill(p, 'huiTian') && p.isAlive && p.willDie);
                if (jxdDie) { log(`${jxdDie.name} 因神霈的代价死亡（不可逆）`); jxdDie.isAlive = false; jxdDie.hp = 0; refreshUI(); }
            }
            currentPhase = '准备阶段'; fengQiPrepareFired = false; jinCuiPrepareFired = false; p409PrepareFired = false; xianShenPrepareFired = false; longTengPrepareFired = false; fengTianPrepareFired = false; tuiBeiFired = false; selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; discardSelectedCards = [];
            players.forEach(pp => { pp.usedXiaoYaoThisTurn = false; pp._usedTrickNames = []; pp._hanMoUsedTricksThisTurn = []; pp._zuiMengOpt1FailedTurn = -1; pp._zhiJianPrepDone = false; pp._ziWenPrepDone = false; pp.geDingUsedThisTurn = false; pp.geDingName = null; pp.extraShaThisTurn = 0; pp._zuiMengActive = false; pp._tianDuPrepDone = false; pp.usedYingBaThisTurn = false; pp.usedHuiShiThisTurn = false; pp.fuHaiDrawnThisTurn = 0; pp.pingDingUsedCards = 0; pp.zuoXingUsedNamesThisTurn = []; });
            feiHuaDone = false;
            shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;
            const p = players[currentPlayerIndex];
            if (hasSkill(p, 'luanSuo')) luanSuoSnapshot(p);
            refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500);
            return;
        }
        const current = players[currentPlayerIndex];
        log(`${current.name} 回合结束`);
        const triggerTianTao = () => {
            if (hasSkill(current, 'tianTao') && current.isAlive) { return tianTao(current); }
            return Promise.resolve();
        };
        triggerTianTao().then(() => {
            current.discardSuitRecord = [];
            current.prepareHandCards = [];
            current.wineBuff = false;
            current.cardsUsedCount = 0;
            const jxd = players.find(p => hasSkill(p, 'huiTian') && p.isAlive && p.hasHuiTian);
            const doHuiTian = () => {
                if (jxd && current.id !== jxd.id && current.hp > jxd.hp && !jxd.willDie) {
                    return new Promise(res => {
                        if (jxd.isHuman) {
                            requestHumanChoice('回天：是否发动？（摸一张牌并执行一个额外回合，之后下一轮开始你死亡）', [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => {
                                if (v) { const resumeIdx = (currentPlayerIndex + 1) % players.length; doHuiTianExtraTurn(jxd, resumeIdx).then(() => res()); }
                                else res();
                            });
                        } else {
                            // AI 姜小弟：2人局默认不发动回天；血量大于 2 时也不发动
                            if (players.length <= 2) { res(); return; }
                            if (jxd.hp > 2) { res(); return; }
                            const resumeIdx = (currentPlayerIndex + 1) % players.length;
                            doHuiTianExtraTurn(jxd, resumeIdx).then(() => res());
                        }
                    });
                }
                return Promise.resolve();
            };
            doHuiTian().then(() => {
                if (!gameStarted) return;
                if (extraTurnActive) return;
                const normalNext = nextTurnPlayer(currentPlayerIndex);   // 背面朝上/被明洪取消回合的角色会被跳过
                let nextIdx = normalNext;
                // 判行·乾：插入一个额外回合（结束后恢复到 normalNext 继续）
                if (pendingExtraTurnPlayer !== null) {
                    const pid = pendingExtraTurnPlayer;
                    pendingExtraTurnPlayer = null;
                    if (players[pid] && players[pid].isAlive) {
                        extraTurnActive = true;
                        resumeAfterExtra = normalNext;
                        resumeAfterExtraPlayer = players[normalNext] || null;
                        nextIdx = pid;
                        log(`额外回合：${players[pid].name} 的额外回合开始（之后从 ${players[normalNext] ? players[normalNext].name : ''} 继续）`);
                    }
                }
                currentPlayerIndex = nextIdx;
                const aliveSorted = players.filter(p => p.isAlive).map(p => p.id).sort((a,b)=>a-b);
                if (aliveSorted.length > 0 && players[currentPlayerIndex].id === aliveSorted[0]) {
                    roundCounter++;
                    players.forEach(pp => { pp.xiaoYaoSeatChangedThisRound = false; });
                    log(`—— 第 ${roundCounter + 1} 轮开始 ——`);
                    const jxdDie = players.find(p => hasSkill(p, 'huiTian') && p.isAlive && p.willDie);
                    if (jxdDie) { log(`${jxdDie.name} 因神霈的代价死亡（不可逆）`); jxdDie.isAlive = false; jxdDie.hp = 0; refreshUI(); if (checkGameOver()) return; }
                }
                currentPhase = '准备阶段'; fengQiPrepareFired = false; jinCuiPrepareFired = false; p409PrepareFired = false; xianShenPrepareFired = false; longTengPrepareFired = false; fengTianPrepareFired = false; tuiBeiFired = false; selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; discardSelectedCards = [];
                shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;feiHuaDone = false;
                players.forEach(pp => { pp.usedXiaoYaoThisTurn = false; pp._usedTrickNames = []; pp._hanMoUsedTricksThisTurn = []; pp._zuiMengOpt1FailedTurn = -1; pp._zhiJianPrepDone = false; pp.extraShaThisTurn = 0; pp._zuiMengActive = false; pp._tianDuPrepDone = false; pp.usedYingBaThisTurn = false; pp.usedHuiShiThisTurn = false; pp.fuHaiDrawnThisTurn = 0; pp.pingDingUsedCards = 0; pp.zuoXingUsedNamesThisTurn = []; });
                const p = players[currentPlayerIndex];
                if (hasSkill(p, 'luanSuo')) luanSuoSnapshot(p);
                refreshUI(); gameSetTimeout(() => advanceToNextPhase(), 500);
            });
        });
    }

    function tianTao(player) {
        return new Promise((resolve) => {
            log(`${player.name} 发动【天涛】`);
            const chooseZone = () => new Promise(res => {
                if (player.isHuman) { requestHumanChoice('天涛：选择一个区域弃置', [{ label: '手牌区', value: 'hand' }, { label: '装备区', value: 'equip' }, { label: '判定区', value: 'judge' }]).then(v => res(v || 'hand')); }
                else {
                    // AI 天涛优先级：敌人有装备 → 装备区；否则敌人手牌≤3或有敌人血量为1 → 手牌区；否则 → 判定区
                    const others = players.filter(p => p.isAlive && p.id !== player.id);
                    const enemies = others.filter(p => p.identity !== player.identity);
                    const foes = enemies.length ? enemies : others;
                    const hasEquip = foes.some(p => getAllEquipCards(p).some(e => e.card.name !== '翠竹剑'));
                    const weakFoe = foes.some(p => p.hand.length <= 3 || p.hp <= 1);
                    // 手里有桃时不选弃自己的手牌区
                    const hasTao = player.hand.some(c => c.name === '桃');
                    const z0 = hasEquip ? 'equip' : ((!hasTao && weakFoe) ? 'hand' : 'judge');
                    if (gameMode === 'ai') {
                        aiDemoBusy = true;
                        aiDemoChoice('天涛：选择一个区域弃置', ['手牌区', '装备区', '判定区'], [z0 === 'hand' ? '手牌区' : z0 === 'equip' ? '装备区' : '判定区']).catch(() => {}).then(() => { aiDemoBusy = false; res(z0); });
                        return;
                    }
                    res(z0);
                }
            });
            chooseZone().then(zone => {
                log(`天涛：选择区域【${zone === 'hand' ? '手牌区' : zone === 'equip' ? '装备区' : '判定区'}】`);
                const ownDiscarded = [];
                if (zone === 'hand') {
                    const cards = player.hand.slice();
                    cards.forEach(c => { const idx = player.hand.indexOf(c); if (idx !== -1) { player.hand.splice(idx, 1); discardPile.push(c); recordDiscard(player, c); onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); ownDiscarded.push(c); } });
                    log(`${player.name} 弃置了手牌区全部 ${cards.length} 张牌`);
                } else if (zone === 'equip') {
                    const equips = getAllEquipCards(player).filter(e => e.card.name !== '翠竹剑');
                    equips.forEach(e => { removeEquip(player, e.slot); discardPile.push(e.card); ownDiscarded.push(e.card); });
                    log(`${player.name} 弃置了装备区全部 ${equips.length} 张牌（翠竹剑除外）`);
                } else if (zone === 'judge') {
                    const keptZhu = player.judgeArea.filter(c => c.isZhu);
                    const judges = player.judgeArea.filter(c => !c.isZhu);
                    player.judgeArea = keptZhu;
                    hookJudgeArea(player);   // 重建后重新挂接（弃置时动画起点才正确）
                    judges.forEach(c => { discardPile.push(c); ownDiscarded.push(c); });
                    log(`${player.name} 弃置了判定区 ${judges.length} 张牌（竹不可弃置）`);
                }
                refreshUI();
                // 弃置了自己的牌且其中没有【杀】→ 自己也失去1点体力
                if (ownDiscarded.length > 0 && !ownDiscarded.some(c => SHA_NAMES.includes(c.name))) {
                    log(`天涛：${player.name} 弃置的自己的牌中没有【杀】，失去1点体力`);
                    if (!tongTouPreventLoss(player, '失去 1 点体力')) {
                        player.hp -= 1;
                        notifyHpLost(player, 1, { type: 'loss' });
                        if (player.hp <= 0) startDyingCheck(player);
                    }
                    refreshUI();
                }
                const others = players.filter(p => p.isAlive && p.id !== player.id);
                if (others.length === 0) { resolve(); return; }
                const selectOthers = () => new Promise(res => {
                    if (player.isHuman) {
                        const opts = others.map(p => ({ label: p.name, value: p }));
                        const chosen = [];
                        const askNext = (i) => {
                            if (i >= opts.length) { log('天涛：选人完成 ' + chosen.length); res(chosen); return; }
                            requestHumanChoice(`是否弃置 ${opts[i].label} 的${zone === 'hand' ? '手牌' : zone === 'equip' ? '装备' : '判定'}区一张牌？`, [{ label: '是', value: true }, { label: '否', value: false }]).then(v => { if (v) chosen.push(opts[i].value); askNext(i + 1); });
                        };
                        askNext(0);
                    } else {
                        // AI 选目标：优先敌人，且只选对应区域有牌可弃的角色
                        const canDiscard = p => {
                            if (zone === 'hand') return p.hand.length > 0;
                            if (zone === 'equip') return getAllEquipCards(p).some(e => e.card.name !== '翠竹剑');
                            return p.judgeArea.some(c => !c.isZhu);
                        };
                        let pool = others.filter(canDiscard);
                        if (pool.length === 0) { res([]); return; }
                        const enemyPool = pool.filter(p => p.identity !== player.identity);
                        if (enemyPool.length > 0) pool = enemyPool;
                        pool = pool.slice().sort((a, b) => (zone === 'hand' ? (a.hand.length - b.hand.length) || (a.hp - b.hp) : (a.hp - b.hp)));
                        const chosen0 = pool.slice(0, Math.min(pool.length, 2));
                        if (gameMode === 'ai') {
                            aiDemoBusy = true;
                            aiDemoChoice('天涛：选择弃置目标（最多 2 名）', others.map(p => p.name), chosen0.map(p => p.name)).catch(() => {}).then(() => { aiDemoBusy = false; res(chosen0); });
                            return;
                        }
                        res(chosen0);
                    }
                });
                selectOthers().then(chosenOthers => {
                    let i = 0;
                    const next = () => {
                        log(`天涛：处理第 ${i} 个目标，共 ${chosenOthers.length}`);
                        if (i >= chosenOthers.length) { resolve(); return; }
                        const target = chosenOthers[i++];
                        let discardedCard = null;
                        if (zone === 'hand') {
                            if (target.hand.length > 0) { let idx = 0; target.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(target.hand[idx])) idx = k; }); discardedCard = target.hand.splice(idx, 1)[0]; discardPile.push(discardedCard); recordDiscard(target, discardedCard); onMagneticCardLeaveHand(target, discardedCard); onCardLeaveHand(target, discardedCard); }
                        } else if (zone === 'equip') {
                            const equips = getAllEquipCards(target).filter(e => e.card.name !== '翠竹剑');
                            let discarded = 0;
                            if (equips.length > 0) { const e = equips.reduce((a, b) => aiCardValue(b.card) > aiCardValue(a.card) ? b : a); removeEquip(target, e.slot); discardPile.push(e.card); discardedCard = e.card; }
                        } else if (zone === 'judge') {
                            const zIdx = target.judgeArea.findIndex(c => !c.isZhu);
                            if (zIdx !== -1) { discardedCard = target.judgeArea.splice(zIdx, 1)[0]; discardPile.push(discardedCard); }
                        }
                        if (discardedCard) {
                            log(`${player.name} 弃置 ${target.name} 的 ${discardedCard.name}`);
                            if (!SHA_NAMES.includes(discardedCard.name)) { log(`天涛：${target.name} 被弃置非【杀】的牌，失去1点体力`); if (!tongTouPreventLoss(target, '失去 1 点体力')) { target.hp -= 1; notifyHpLost(target, 1, { type: 'loss' }); if (target.hp <= 0) startDyingCheck(target); } }
                        } else {
                            log(`${player.name} 未能弃置 ${target.name} 的${zone === 'hand' ? '手牌' : zone === 'equip' ? '装备' : '判定'}区牌`);
                        }
                        refreshUI(); setTimeout(next, 400);
                    };
                    next();
                });
            });
        });
    }

    function shenPei(player) {
        return new Promise((resolve) => {
            log(`${player.name} 发动【神霈】（限定技）`);
            player.usedShenPei = true;
            const X = player.dyingCount;
            player.hp += X;
            log(`${player.name} 回复 ${X} 点体力（当前${player.hp}）`);
            const others = players.filter(p => p.isAlive && p.id !== player.id);
            if (others.length > 0) {
                const pickTarget = () => new Promise(res => {
                    if (player.isHuman) { requestHumanChoice('神霈：对一名角色造成雷电伤害', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || others[0])); }
                    else { res(aiBestEnemy(player, p => others.indexOf(p) >= 0) || others[0]); }
                });
                pickTarget().then(t => {
                    if (t) { log(`神霈：对 ${t.name} 造成 ${X} 点雷电伤害`); doDamage(t, X, 'thunder', player); }
                    player.hasHuiTian = true; log(`${player.name} 获得技能【回天】`);
                    refreshUI(); resolve();
                });
            } else { player.hasHuiTian = true; log(`${player.name} 获得技能【回天】`); refreshUI(); resolve(); }
        });
    }

    function doHuiTianExtraTurn(jxd, resumeIdx) {
        return new Promise((resolve) => {
            log(`回天：${jxd.name} 摸一张牌并执行一个额外回合`);
            jxd.willDie = true;
            const c = drawCard(); if (c) jxd.hand.push(c);
            extraTurnActive = true;
            resumeAfterExtra = resumeIdx;
            resumeAfterExtraPlayer = players[resumeIdx] || null;
            currentPlayerIndex = jxd.id;
            currentPhase = '准备阶段';
            fengQiPrepareFired = false;
            jinCuiPrepareFired = false;
            p409PrepareFired = false;
            xianShenPrepareFired = false; longTengPrepareFired = false; fengTianPrepareFired = false; tuiBeiFired = false;
            selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; discardSelectedCards = [];
            shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;
            refreshUI();
            gameSetTimeout(() => {
                currentPhase = '判定阶段'; refreshUI();
                gameSetTimeout(() => {
                    currentPhase = '摸牌阶段';
                    const c1 = drawCard(); const c2 = drawCard(); if (c1) jxd.hand.push(c1); if (c2) jxd.hand.push(c2);
                    log(`${jxd.name} 回天额外回合摸两张牌`);
                    refreshUI();
                    gameSetTimeout(() => {
                        currentPhase = '出牌阶段'; refreshUI();
                        try { zuiMengOnPlayPhaseStart(jxd); } catch (e) { console.error('[zuiMeng@huiTian]', e); }
                        if (jxd.isHuman) { /* 等待人类操作，点结束阶段 */ }
                        else { gameSetTimeout(() => aiPlayPhase(jxd), 800); }
                    }, 400);
                }, 400);
            }, 400);
        });
    }

    function recordDiscard(player, card) {
        if (card && card.suit && !player.discardSuitRecord.includes(card.suit)) {
            player.discardSuitRecord.push(card.suit);
            if (hasSkill(player, 'tieSuo')) refreshUI();
        }
        // 本回合进弃牌堆的牌名/花色（神味、神杀用）
        if (card && card.name) {
            discardLogThisTurn.names[card.name] = true;
            if (card.suit) discardLogThisTurn.suits[card.suit] = true;
        }
    }

    function canUseAsIronChain(player, card) {
        if (!hasSkill(player, 'tieSuo')) return false;
        if (!player.prepareHandCards || !player.prepareHandCards.includes(card)) return false;
        return !player.discardSuitRecord.includes(card.suit);
    }

    function useIronChain(user, targets) {
        if (targets.length >= 1) { targets.forEach(target => { if (chainedPlayers.has(target.id)) { chainedPlayers.delete(target.id); log(`${target.name} 解除铁索`); } else { chainedPlayers.add(target.id); log(`${target.name} 被铁索连环`); } }); }
    }

    // 神庞统加强：使用或重铸铁索连环时，摸场上横置人数张牌（每张铁索连环触发一次）
    function luanFengDrawForIronChain(user) {
        if (!user || !hasSkill(user, 'luanSuo')) return;
        const n = chainedPlayers.size;
        if (n > 0) {
            for (let i = 0; i < n; i++) { const c = drawCard(); if (c) user.hand.push(c); }
            log(`${user.name} 使用或重铸铁索连环，摸 ${n} 张牌（场上横置 ${n} 人）`);
        }
    }

    // 【技能·凤燎】使用仅指定 1 个目标的牌时触发（技能自带武将校验）
    function triggerFengLiao(player, target, targetCount) {
        if (!hasSkill(player, 'fengLiao') || targetCount !== 1 || !target.isAlive) return;
        if (player.yinYang === '阳') { const c = drawCard(); if (c) target.hand.push(c); log(`凤燎·阳：${target.name} 摸一张牌`); player.yinYang = '阴'; }
        else { log(`凤燎·阴：${target.name} 受到1点火焰伤害`); player.yinYang = '阳'; doDamage(target, 1, 'fire', player); }
    }

    // ===== 受击特效（播放完才真正掉血）=====
    //  普通伤害：斧劈 + 斩击；火焰伤害：爆炸；雷电伤害：闪电劈下
    const DAMAGE_FX_MS = 420;
    function makeFxBox(pos) {
        const box = document.createElement('div');
        box.className = 'dmg-fx';
        box.style.left = pos.x + 'px';
        box.style.top = pos.y + 'px';
        document.body.appendChild(box);
        return box;
    }
    function fxScreenFlash(bg, opacity, ms) {
        const sc = document.createElement('div');
        sc.className = 'fx-screen';
        sc.style.background = bg;
        sc.style.setProperty('--fxo', String(opacity));
        document.body.appendChild(sc);
        setTimeout(() => sc.remove(), ms || 600);
    }

    // 火焰伤害：爆炸
    function playFireExplosionFx(pos) {
        const box = makeFxBox(pos);
        const ball = document.createElement('div'); ball.className = 'fx-fireball'; box.appendChild(ball);
        const wave = document.createElement('div'); wave.className = 'fx-shockwave'; box.appendChild(wave);
        for (let i = 0; i < 20; i++) {
            const e = document.createElement('div');
            e.className = 'fx-ember';
            const ang = Math.random() * Math.PI * 2;
            const dist = 50 + Math.random() * 130;
            e.style.setProperty('--ex', Math.round(Math.cos(ang) * dist) + 'px');
            e.style.setProperty('--ey', Math.round(Math.sin(ang) * dist - 30) + 'px');
            e.style.animationDelay = (Math.random() * 0.1) + 's';
            box.appendChild(e);
        }
        setTimeout(() => box.remove(), 1000);
        fxScreenFlash('radial-gradient(circle at 50% 60%, rgba(255,150,40,0.55), rgba(255,60,0,0.12))', 0.55, 620);
    }

    // 雷电伤害：闪电劈下
    function playThunderStrikeFx(pos) {
        const box = makeFxBox(pos);
        const bolt = document.createElement('div');
        bolt.className = 'fx-bolt';
        bolt.style.bottom = '0px';
        bolt.style.height = Math.max(180, pos.y) + 'px';   // 从屏幕顶端劈到卡面
        box.appendChild(bolt);
        for (let i = 0; i < 6; i++) {
            const a = document.createElement('div');
            a.className = 'fx-arc';
            a.style.setProperty('--ar', Math.round(Math.random() * 360) + 'deg');
            a.style.left = Math.round(Math.random() * 30 - 15) + 'px';
            a.style.animationDelay = (0.05 + Math.random() * 0.15) + 's';
            box.appendChild(a);
        }
        setTimeout(() => box.remove(), 1000);
        fxScreenFlash('radial-gradient(circle at 50% 50%, rgba(205,242,255,0.75), rgba(90,160,255,0.22))', 0.7, 620);
    }

    // 普通伤害：斧劈 + 斩击
    function playAxeSlashFx(pos) {
        const box = makeFxBox(pos);
        const axe = document.createElement('div');
        axe.className = 'dmg-axe';
        axe.textContent = '🪓';
        box.appendChild(axe);
        const slash = document.createElement('div');
        slash.className = 'dmg-slash';
        box.appendChild(slash);
        const flash = document.createElement('div');
        flash.className = 'dmg-flash';
        box.appendChild(flash);
        setTimeout(() => box.remove(), 950);
    }

    function playDamageFx(target, damageType) {
        const pos = getPlayerCardPosition(target);
        const cardEl = document.querySelector(`[data-player-index="${target.id}"]`);
        if (cardEl) { cardEl.classList.add('damaged'); setTimeout(() => cardEl.classList.remove('damaged'), 520); }
        if (!pos) return;
        if (damageType === 'fire') { playFireExplosionFx(pos); return; }
        if (damageType === 'thunder') { playThunderStrikeFx(pos); return; }
        playAxeSlashFx(pos);
    }

    // ===== 武将·戴维（征拜 / 涛进 / 保义）=====
    // 按要求：戴维不添加操作界面，技能通过 API（EvoEngine.actIntent / EvoEngine.daiwei）触发，
    // 需要抉择之处自动选择，避免弹出选择窗口。
    function daiweiVirtualSha() {
        return { name: '杀', suit: '', point: '', color: 'none', type: 'basic', virtual: true };
    }

    // 保义：把一张手牌交给目标
    function baoYiTransfer(holder, target, card) {
        if (!holder || !card) return;
        const idx = holder.hand.indexOf(card);
        if (idx === -1) return;
        holder.hand.splice(idx, 1);
        onCardLeaveHand(holder, card);
        if (target && target.isAlive) {
            target.hand.push(card);
            log(`保义：${holder.name} 将【${card.name}】交给 ${target.name}`);
        } else {
            discardPile.push(card);
            log(`保义：${holder.name} 弃置【${card.name}】`);
        }
        refreshUI();
    }

    // 保义：指定点数，从牌堆获得一张该点数的牌
    function baoYiGainPointCard(holder) {
        return new Promise(resolve => {
            if (!holder || !holder.isAlive || !deckPile.length) { resolve(null); return; }
            const order = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
            const pts = [...new Set(deckPile.map(c => c.point))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
            const take = (point) => {
                let idx = -1;
                for (let k = deckPile.length - 1; k >= 0; k--) if (deckPile[k].point === point) { idx = k; break; }
                if (idx === -1) { log(`保义：牌堆中没有点数为 ${point} 的牌`); resolve(null); return; }
                const c = deckPile.splice(idx, 1)[0];
                c._fromDeck = true;
                holder.hand.push(c);
                updateDeckCount();
                log(`保义：${holder.name} 指定点数 ${point}，获得【${c.name}】`);
                refreshUI();
                resolve(c);
            };
            if (!holder.isHuman) {
                const keyNames = ['桃', '无懈可击', '闪', '杀', '酒'];
                // 优先拿征拜没用过的点数（避开禁弃点数），再按有价值的牌名挑
                const _notBanned = pts.filter(p => !(holder.zhengBaiBanPoints || []).includes(p));
                const _cand = _notBanned.length ? _notBanned : pts;
                const best = _cand.find(p => deckPile.some(c => c.point === p && keyNames.includes(c.name))) || _cand[0];
                take(best);
                return;
            }
            const opts = pts.map(p => ({ label: `点数 ${p}`, value: p }));
            requestHumanChoice(`保义：选择要获得的点数（从牌堆获得一张该点数的牌）`, opts, holder).then(v => {
                take(v || pts[0]);
            });
        });
    }

    // 保义：AI 给牌优先级（数值越小越先给出）：
    // 非武器、非减一马的装备 > 其他牌 > 桃/酒 > 闪
    function baoYiGivePriority(c) {
        if (!c) return 9;
        if (c.type === 'equip' && c.subType !== 'weapon' && c.subType !== '-1') return 0;
        if (c.name === '桃' || c.name === '酒') return 2;
        if (c.name === '闪') return 3;
        return 1;
    }

    // 保义：让戴维自己挑一张手牌交出去（AI 按优先级挑）
    function baoYiChooseAndGive(holder, target) {
        return new Promise(resolve => {
            if (!holder || !holder.hand || holder.hand.length === 0) { resolve(); return; }
            if (!holder.isHuman) {
                const pick = holder.hand.slice().sort((a, b) => (baoYiGivePriority(a) - baoYiGivePriority(b)) || (aiCardValue(a) - aiCardValue(b)))[0];
                baoYiTransfer(holder, target, pick);
                baoYiGainPointCard(holder).then(() => resolve());
                return;
            }
            const opts = holder.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }));
            requestHumanChoice(`保义：选择一张手牌交给 ${(target && target.name) || '…'}`, opts, holder).then(v => {
                const card = (v && holder.hand.indexOf(v) !== -1) ? v : (holder.hand[0] || null);
                if (card) baoYiTransfer(holder, target, card);
                baoYiGainPointCard(holder).then(() => resolve());
            });
        });
    }

    // 保义：可以发动武器牌效果却没有发动
    function baoYiOnWeaponSkipped(holder, target) {
        if (!hasSkill(holder, 'baoYi')) return Promise.resolve();
        if (!holder.isAlive) return Promise.resolve();
        if (!holder.hand || holder.hand.length === 0) { log(`保义：${holder.name} 没有手牌，无法发动`); return Promise.resolve(); }
        return baoYiChooseAndGive(holder, target);
    }

    // 保义：令一名角色濒死时
    function baoYiOnDying(holder, target) {
        if (!hasSkill(holder, 'baoYi')) return Promise.resolve();
        if (!holder.isAlive) return Promise.resolve();
        if (!holder.hand || holder.hand.length === 0) { log(`保义：${holder.name} 没有手牌，无法发动`); return Promise.resolve(); }
        return baoYiChooseAndGive(holder, target);
    }

    // 征拜：造成伤害后的后续（距离+1、摸距离+1张牌、禁点的牌不计手牌上限）
    function zhengBaiAfterDamage(user, target, points) {
        if (!user || !target) return;
        if (!hasSkill(user, 'zhengBai')) return;
        // 先按“伤害发生时”的距离算摸牌数（距离+1张），再挂上“本回合与你距离+1”的标记
        const dist = getDistance(user, target);
        const _zcnt = (target.zhengBaiDistFrom === user.id && target.zhengBaiDistTurn === turnCounter) ? ((target.zhengBaiDistCount || 1) + 1) : 1;
        target.zhengBaiDistFrom = user.id;
        target.zhengBaiDistTurn = turnCounter;
        target.zhengBaiDistCount = _zcnt;
        log(`征拜：${target.name} 本回合与 ${user.name} 计算距离+${_zcnt}`);
        const drawCount = dist + 1;
        for (let i = 0; i < drawCount; i++) {
            const c = drawCard();
            if (!c) break;
            user.hand.push(c);
        }
        log(`征拜：${user.name} 摸 ${drawCount} 张牌`);
        if (points && points.length) {
            points.forEach(pt => { if (pt && user.zhengBaiBanPoints.indexOf(pt) === -1) user.zhengBaiBanPoints.push(pt); });
            log(`征拜：${user.name} 本回合不能弃置点数 ${points.join('、')} 的牌，且这些牌不计入手牌上限`);
        }
        refreshUI();
    }

    // 水戒（涛进）：弃置牌时，视为对所有手牌数不大于弃牌数的其他角色使用一张无距离限制的杀
    function daiweiShuiJieOnDiscard(player, count) {
        return new Promise(async (resolve) => {
            try {
                if (!player || !player.isAlive || !hasSkill(player, 'taoJin') || !count) { resolve(); return; }
                const targets = players.filter(p => p.isAlive && p.id !== player.id && p.hand.length <= count * 2);
                if (!targets.length) { resolve(); return; }
                log(`水戒：${player.name} 弃置 ${count} 张牌，视为对 ${targets.map(t => t.name).join('、')} 使用无距离限制的【杀】`);
                const virtualSha = daiweiVirtualSha();
                virtualSha._shuiJie = true;
                for (const t of targets) {
                    if (!t.isAlive) continue;
                    await resolveSha(player, t, virtualSha, true, false, true);
                }
            } catch (e) { console.error('水戒结算出错', e); }
            refreshUI();
            resolve();
        });
    }

    // 涛进：手牌中「此时无法使用」的牌
    function daiweiCannotUseNow(card) {
        const self = players[currentPlayerIndex];
        if (!self || !card) return true;
        if (!canUseAsOriginal(self, card)) return true;
        const name = card.name;
        if (name === '闪' || name === '无懈可击') return true;
        if (SHA_NAMES.includes(name)) {
            if (shaUsedThisTurn && !hasWeapon(self, '诸葛连弩') && (self.extraShaThisTurn || 0) <= 0) return true;
            const range = getAttackRange(self);
            const hasEnemy = players.some(p => p.isAlive && p.id !== self.id && getDistance(self, p) <= range);
            if (!hasEnemy) return true;
            return false;
        }
        if (name === '桃') return self.hp >= self.maxHp;
        if (name === '酒') return !!wineUsedThisTurn;
        if (name === '借刀杀人') {
            // 场上没有其他角色装备武器时，借刀杀人无法指定目标，按无法使用处理（涛进也会重铸它）
            const hasWeaponTarget = players.some(p => p.isAlive && p.id !== self.id && p.equipment && p.equipment.weapon);
            if (!hasWeaponTarget) return true;
        }
        return false;   // 装备、锦囊等视为可以使用
    }

    // 涛进选项 2：从牌堆顶获得 count 张点数各不相同的牌
    function taoJinGainDistinctCards(player, count) {
        const gained = [];
        for (let n = 0; n < count; n++) {
            const used = new Set(gained.map(c => c.point));
            let idx = -1;
            for (let k = deckPile.length - 1; k >= 0; k--) {
                if (!used.has(deckPile[k].point)) { idx = k; break; }
            }
            if (idx === -1) break;
            const c = deckPile.splice(idx, 1)[0];
            c._fromDeck = true;
            player.hand.push(c);
            gained.push(c);
        }
        updateDeckCount();
        return gained;
    }

    // 征拜（API）：弃置至少两张牌，视为使用一张无次数限制的杀
    function daiweiZhengBai(uids, targetSeat) {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive) return { ok: false, code: 'NO_CURRENT' };
        if (!hasSkill(self, 'zhengBai')) return { ok: false, code: 'NO_SKILL' };
        if (currentPhase !== '出牌阶段') return { ok: false, code: 'WRONG_PHASE' };
        if (!Array.isArray(uids) || uids.length < 2) return { ok: false, code: 'NEED_TWO_CARDS' };
        const cards = [];
        for (const uid of uids) {
            const c = self.hand.find(x => x.uid === uid);
            if (!c) return { ok: false, code: 'CARD_NOT_IN_HAND', uid };
            if (self.zhengBaiBanPoints.indexOf(c.point) !== -1) return { ok: false, code: 'BANNED_POINT', uid };
            cards.push(c);
        }
        const target = players[targetSeat];
        if (!target || !target.isAlive || target.id === self.id) return { ok: false, code: 'BAD_TARGET' };
        if (getDistance(self, target) > getAttackRange(self)) return { ok: false, code: 'OUT_OF_RANGE' };
        const points = [...new Set(cards.map(c => c.point).filter(Boolean))];
        self._zhengBaiPending = { targetId: target.id, points: points.slice(), turn: turnCounter };
        const removed = cards.slice();
        removed.forEach(c => {
            const i = self.hand.indexOf(c);
            if (i !== -1) {
                self.hand.splice(i, 1);
                discardPile.push(c);
                recordDiscard(self, c);
                onMagneticCardLeaveHand(self, c);
                onCardLeaveHand(self, c);
            }
        });
        log(`征拜：${self.name} 弃置 ${removed.length} 张牌，视为对 ${target.name} 使用【杀】`);
        flashSkill(self, '征拜');
        refreshUI();
        (async () => {
            await daiweiShuiJieOnDiscard(self, removed.length);
            if (target.isAlive) await resolveSha(self, target, daiweiVirtualSha(), true, false, false);
            setTimeout(() => {
                if (self._zhengBaiPending && self._zhengBaiPending.targetId === target.id) self._zhengBaiPending = null;
            }, 2500);
        })().catch(e => console.error('征拜结算出错', e));
        return { ok: true, points: points };
    }

    // 涛进（API）：重铸所有此时无法使用的牌，然后依次选择「包含的花色数」项
    // choices: [{id:1},{id:2},{id:3, targetSeat},{id:4, targetSeats:[...]}]，X 为有效选择的次序（1 起）
    function daiweiTaoJin(choices) {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive) return { ok: false, code: 'NO_CURRENT' };
        if (!hasSkill(self, 'taoJin')) return { ok: false, code: 'NO_SKILL' };
        if (currentPhase !== '出牌阶段') return { ok: false, code: 'WRONG_PHASE' };
        if (self.taoJinUsedThisTurn) return { ok: false, code: 'USED' };
        const unusable = self.hand.filter(c => daiweiCannotUseNow(c));
        if (!unusable.length) return { ok: false, code: 'NO_UNUSABLE' };
        const suits = [...new Set(unusable.map(c => c.suit).filter(Boolean))];
        const N = suits.length;
        self.taoJinUsedThisTurn = true;
        // 涛进：重铸 X 张 → 接下来你使用的 X 张牌不能被响应
        self.taoJinFreeResponses = (self.taoJinFreeResponses || 0) + unusable.length;
        log(`涛进：${self.name} 重铸 ${unusable.length} 张无法使用的牌（花色数 ${N}）`);
        flashSkill(self, '涛进');
        unusable.forEach(c => {
            const i = self.hand.indexOf(c);
            if (i !== -1) self.hand.splice(i, 1);
            discardPile.push(c);
            recordDiscard(self, c);
            onMagneticCardLeaveHand(self, c);
            onCardLeaveHand(self, c);
            const nc = drawCard();
            if (nc) self.hand.push(nc);
        });
        const list = Array.isArray(choices) ? choices : [];
        const usedIds = [];
        const resolved = [];
        let order = 0;
        for (const ch of list) {
            if (!ch || !ch.id) continue;
            const id = Number(ch.id);
            if (id < 1 || id > 4 || usedIds.includes(id)) continue;
            if (order >= N) break;
            usedIds.push(id);
            order++;
            const X = order;
            if (id === 1) {
                self.attackRangeBonus = (self.attackRangeBonus || 0) + X;
                log(`涛进：攻击距离+${X}`);
                resolved.push({ id, X });
            } else if (id === 2) {
                const gained = taoJinGainDistinctCards(self, X);
                log(`涛进：获得 ${gained.length} 张点数各不相同的牌（${gained.map(c => c.name).join('、') || '无'}）`);
                resolved.push({ id, X, got: gained.length });
            } else if (id === 3) {
                const t = players[ch.targetSeat];
                if (!t || !t.isAlive) { order--; usedIds.pop(); continue; }
                t.handLimitPenaltyNext = (t.handLimitPenaltyNext || 0) + X;
                log(`涛进：${t.name} 下回合手牌上限-${X}`);
                resolved.push({ id, X, target: t.name });
            } else if (id === 4) {
                let seats = Array.isArray(ch.targetSeats) && ch.targetSeats.length
                    ? ch.targetSeats.slice(0, X)
                    : players.filter(p => p.isAlive && p.id !== self.id).slice(0, X).map(p => p.id);
                seats.forEach(seat => {
                    const t = players[seat];
                    if (!t || !t.isAlive) return;
                    if (tongTouPreventLoss(t, '失去 1 点体力')) return;
                    t.hp -= 1;
                    log(`涛进：${self.name} 令 ${t.name} 失去1点体力`);
                    if (t.hp <= 0) startDyingCheck(t);
                });
                resolved.push({ id, X, targets: seats });
            }
        }
        refreshUI();
        return { ok: true, suitCount: N, resolved: resolved };
    }

    // 征拜（界面流程）：选张数 → 选牌 → 选目标 → 弃牌视为使用杀
    function zhengBaiActivateUI() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman) return;
        if (!hasSkill(self, 'zhengBai') || currentPhase !== '出牌阶段') return;
        if (animationLock || pauseCount > 0) return;
        const pool = self.hand.filter(c => !(self.zhengBaiBanPoints || []).includes(c.point));
        const cands = players.filter(p => p.isAlive && p.id !== self.id && getDistance(self, p) <= getAttackRange(self));
        if (pool.length < 2) { log('征拜：可弃置的牌不足两张'); refreshUI(); return; }
        if (!cands.length) { log('征拜：没有合法目标'); refreshUI(); return; }
        requestHumanNumber('征拜：选择要弃置的牌数（至少 2 张）', 2, pool.length, self).then(cnt => {
            if (!cnt || cnt < 2) { refreshUI(); return; }
            requestHumanMultiSelect(self, pool, cnt, `征拜：选择 ${cnt} 张牌弃置`, false).then(sel => {
                if (!Array.isArray(sel) || sel.length !== cnt) { refreshUI(); return; }
                pickTargetFor(self, cands, '征拜：选择【杀】的目标').then(target => {
                    if (!target) { refreshUI(); return; }
                    const res = daiweiZhengBai(sel.map(c => c.uid), target.id);
                    if (!res || !res.ok) log(`征拜：无法发动（${(res && res.code) || 'UNKNOWN'}）`);
                    refreshUI();
                });
            });
        });
    }

    // 涛进（界面流程）：重铸所有无法使用的牌，按花色数依次选 1..4（X = 选择次序）
    function taoJinActivateUI() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman) return;
        if (!hasSkill(self, 'taoJin') || currentPhase !== '出牌阶段') return;
        if (self.taoJinUsedThisTurn) return;
        if (animationLock || pauseCount > 0) return;
        const unusable = self.hand.filter(c => daiweiCannotUseNow(c));
        if (!unusable.length) { log('涛进：没有此时无法使用的牌'); refreshUI(); return; }
        const N = [...new Set(unusable.map(c => c.suit).filter(Boolean))].length;
        const choices = [];
        const usedIds = [];
        let order = 0;
        const finish = () => {
            const res = daiweiTaoJin(choices);
            if (!res || !res.ok) log(`涛进：无法发动（${(res && res.code) || 'UNKNOWN'}）`);
            refreshUI();
        };
        const next = () => {
            if (order >= N) return finish();
            const X = order + 1;
            const opts = [];
            if (!usedIds.includes(1)) opts.push({ label: `1. 攻击距离+${X}`, value: 1 });
            if (!usedIds.includes(2)) opts.push({ label: `2. 获得${X}张点数各不相同的牌`, value: 2 });
            if (!usedIds.includes(3)) opts.push({ label: `3. 令一名角色下回合手牌上限-${X}`, value: 3 });
            if (!usedIds.includes(4)) opts.push({ label: `4. 令至多${X}名角色失去1点体力`, value: 4 });
            opts.push({ label: '结束选择', value: 0 });
            requestHumanChoice(`涛进：依次选择第 ${X} 项（最多 ${N} 项）`, opts).then(v => {
                if (!v) return finish();
                usedIds.push(v);
                const ch = { id: v };
                if (v === 1 || v === 2) { choices.push(ch); order++; next(); return; }
                if (v === 3) {
                    pickTargetFor(self, players.filter(p => p.isAlive), '涛进：选择手牌上限减少的角色').then(t => {
                        if (!t) { usedIds.pop(); next(); return; }
                        ch.targetSeat = t.id; choices.push(ch); order++; next();
                    });
                    return;
                }
                if (v === 4) {
                    const picked = [];
                    const askSeat = () => {
                        const rest = players.filter(p => p.isAlive && picked.indexOf(p.id) === -1);
                        if (picked.length >= X || !rest.length) {
                            ch.targetSeats = picked.slice(); choices.push(ch); order++; next(); return;
                        }
                        const opts2 = rest.map(p => ({ label: `${p.name}（${p.hp}体力）`, value: p.id }));
                        opts2.push({ label: '选择完毕', value: -1 });
                        requestHumanChoice(`涛进：选择令其失去1点体力的角色（${picked.length}/${X}）`, opts2).then(s => {
                            if (s === -1 || s === undefined || s === null) {
                                ch.targetSeats = picked.slice(); choices.push(ch); order++; next(); return;
                            }
                            picked.push(s); askSeat();
                        });
                    };
                    askSeat();
                }
            });
        };
        next();
    }

    function doDamage(target, amount, damageType, attacker, instant, fxKind, dmgTag) {
        if (!target.isAlive) return;
        // 搏烈：令下一处伤害无效
        if (lieSuppressNextDamage) {
            lieSuppressNextDamage = false;
            log(`搏烈：${target.name} 即将受到的伤害被无效`);
            return;
        }
        // 望色：可转移下一次受到的伤害
        if (target.wangSeTransferId !== null && target.wangSeTransferId !== undefined) {
            const to = players[target.wangSeTransferId];
            target.wangSeTransferId = null;
            if (to && to.isAlive && to.id !== target.id) {
                log(`望色：${target.name} 将这次伤害转移给 ${to.name}`);
                target = to;
            }
        }
        // 渭水：受到有来源伤害且手牌>2 → 给伤害者两张牌并免疫该伤害
        if (attacker && weiShuiTry(target, attacker)) return;
        // 冯河：受到其他角色造成的伤害时，令其获得1个「平定」标记；
        // 若你有手牌且体力上限大于1，防止本次伤害，然后减1点体力上限并选择一项（给1张牌/将体力值调整为体力上限）
        if (attacker && attacker.id !== target.id && hasSkill(target, 'fengHe')) {
            addPingDingMark(attacker, 1);
            if ((target.hand || []).length > 0 && (target.maxHp || 1) > 1) {
                target.maxHp = Math.max(1, target.maxHp - 1);
                log(`冯河：${target.name} 防止了来自 ${attacker.name} 的伤害（体力上限 -1 → ${target.maxHp}）`);
                fengHeChoice(target);
                refreshUI();
                return;
            }
        }
        target.damageTakenCount = (target.damageTakenCount || 0) + 1;   // 供"本回合是否受伤"类判定
        // ── 表现与规则分离（1b） ─────────────────────────────────────────
        // 规则只负责"发事件"：特效由 io.emit 的默认实现（表现层）播放，
        // 联机时这段搬到客户端，服务端不再关心动画。
        //   silent = true：调用方自己播过特效了（神旋、神啼第7项）
        //   fx = 'white' ：播"白色粒子汇聚爆炸"，否则按属性和风播放
        io.emit({
            t: 'damage',
            seat: target.id,
            amount: amount,
            damageType: damageType || 'normal',
            fx: fxKind || null,
            silent: !!instant
        });
        // 保持原有视觉契约：特效先播，DAMAGE_FX_MS 之后才真正掉血
        // 注意用 afterRaw：掉血不能被"正在等待输入"的暂停无限推迟
        if (instant) { applyDamage(target, amount, damageType, attacker, dmgTag); return; }
        io.afterRaw(DAMAGE_FX_MS, () => applyDamage(target, amount, damageType, attacker, dmgTag));
    }

    // 真正结算伤害（受击特效播放完毕后调用）
    function applyDamage(target, amount, damageType, attacker, dmgTag) {
        if (!target || !target.isAlive) return;
        // 孙悟空·铜头：受到伤害时改为摸一张牌并标记之
        if (hasSkill(target, 'tongTou')) {
            const _ttc = drawCard();
            if (_ttc) { _ttc._tongTouMark = true; target.hand.push(_ttc); }
            log(`铜头：${target.name} 受到伤害时改为摸一张牌并标记之`);
            refreshUI();
            return;
        }
        let finalAmount = amount;
        let _xianNiangBonus = false;
        if (attacker && attacker._xianNiangBonus) { attacker._xianNiangBonus = false; _xianNiangBonus = true; }
        if (damageType === 'fire' && hasArmor(target, '藤甲')) { if (!attacker || !isQingGang(attacker)) { finalAmount += 1; log(`${target.name} 藤甲生效，火焰伤害+1`); } }
        if (finalAmount > 1 && hasArmor(target, '白银狮子')) { if (!attacker || !isQingGang(attacker)) { log(`${target.name} 白银狮子生效，伤害减为1点`); finalAmount = 1; } }
        // 情势（选项1）：本张牌的伤害 +1（在所有修正之后结算）
        if (qingShiBonus) { qingShiBonus = false; finalAmount += 1; log('情势：本张牌的伤害 +1'); }
        // 揚威：本回合造成的伤害 +1
        if (attacker && attacker.damagePlusThisTurn) {
            finalAmount += attacker.damagePlusThisTurn;
            log(`揚威：${attacker.name} 本回合造成的伤害 +${attacker.damagePlusThisTurn}`);
        }
        if (_xianNiangBonus) { finalAmount += 1; log(`仙酿：${attacker.name} 的下一次伤害 +1`); }
        // 【护甲】：先扣护甲，护甲不足的部分才溢出到体力（护甲不能挡溢出伤害）
        if ((target.armor || 0) > 0) {
            const absorbed = Math.min(target.armor, finalAmount);
            target.armor -= absorbed;
            finalAmount -= absorbed;
            log(`${target.name} 的护甲抵挡了 ${absorbed} 点伤害（剩余护甲 ${target.armor}）`);
            if (finalAmount <= 0) { refreshUI(); return; }
        }
        const _hpBefore = target.hp;
        target.hp -= finalAmount;
        if (_xianNiangBonus && attacker && attacker.isAlive && target.hand && target.hand.length > 0) {
            const _xnCnt = Math.min(finalAmount, target.hand.length);
            const _xnGot = [];
            for (let _xni = 0; _xni < _xnCnt; _xni++) { const _ri = Math.floor(io.rng() * target.hand.length); const _c = target.hand.splice(_ri, 1)[0]; if (_c) { attacker.hand.push(_c); _xnGot.push(_c); } }
            if (_xnGot.length) log(`仙酿：${attacker.name} 获得了 ${target.name} 的 ${_xnGot.length} 张手牌`);
        }
        refreshUI();   // 特效播完后刷新卡面，血量此时才下降
        showParticles(target, damageType || 'normal');
        log(`${target.name} 受到${finalAmount}点${damageType === 'fire' ? '火焰' : damageType === 'thunder' ? '雷电' : ''}伤害 (剩余${hpText(target.hp)}体力)`);
        // 揽士：老靳受到伤害 → 伤害来源增加等量体力上限
        if (attacker && attacker !== target && attacker.isAlive && hasSkill(target, 'lanShi')) {
            attacker.maxHp += finalAmount;
            log(`揽士：${target.name} 受到伤害，${attacker.name} 体力上限 +${finalAmount}（当前 ${attacker.maxHp}）`);
            refreshUI();
        }
        // 征拜：本次伤害来自戴维的征拜杀 → 结算后续（距离+1、摸牌、点数禁令）
        if (attacker && attacker._zhengBaiPending && attacker._zhengBaiPending.targetId === target.id && attacker._zhengBaiPending.turn === turnCounter) {
            const _zb = attacker._zhengBaiPending; attacker._zhengBaiPending = null;
            try { zhengBaiAfterDamage(attacker, target, _zb.points || []); } catch (e) { console.error('征拜后续出错', e); }
        }
        // ★ 遗计优先结算：先发动遗计，再走其它受伤触发（仇志/禳星/反伤…）
        //   规则点："受到 1 点伤害后"→ 每点各触发一次，按顺序来
        if (hasSkill(target, 'yiJi') && target.isAlive) {
            const times = Math.max(1, finalAmount);
            let seq = Promise.resolve();
            for (let k = 0; k < times; k++) seq = seq.then(function () { return yiJi(target, '受到伤害后'); });
        }
        // 上施：每局第一次令角色进入濒死 → 该角色回复至 1，自己获得 1 护甲
        if (target.hp <= 0 && attacker && attacker !== target) {
            try { if (shangShiOnDying(attacker, target)) { notifyHpLost(target, finalAmount, { type: 'damage', damageType: damageType || 'normal', source: attacker }); return; } } catch (e) {}
        }
        // 保义：戴维令一名角色濒死时，将一张手牌交给该角色并指定点数获得一张牌
        if (target.hp <= 0 && _hpBefore > 0 && attacker && attacker !== target && attacker.isAlive && hasSkill(attacker, 'baoYi')) {
            try { baoYiOnDying(attacker, target); } catch (e) { console.error('保义濒死触发出错', e); }
        }
        // 体力被扣减通知（祭风卧龙·禳星 的累计计数）
        notifyHpLost(target, finalAmount, { type: 'damage', damageType: damageType || 'normal', source: attacker });
        // 仇志：每造成或受到一点火焰伤害就摸一张牌
        if (damageType === 'fire') {
            const chouZhiDrawn = new Set();
            if (attacker && attacker !== target && attacker.isAlive && hasSkill(attacker, 'chouZhi')) {
                for (let i = 0; i < finalAmount; i++) { const c = drawCard(); if (c) attacker.hand.push(c); }
                chouZhiDrawn.add(attacker.id);
                log(`仇志：${attacker.name} 造成 ${finalAmount} 点火焰伤害，摸 ${finalAmount} 张牌`);
            }
            if (target && target.isAlive && hasSkill(target, 'chouZhi') && !chouZhiDrawn.has(target.id)) {
                for (let i = 0; i < finalAmount; i++) { const c = drawCard(); if (c) target.hand.push(c); }
                log(`仇志：${target.name} 受到 ${finalAmount} 点火焰伤害，摸 ${finalAmount} 张牌`);
            }
            refreshUI();
        }
        // 斩月：累计本【杀】的伤害总数
        if (attacker && attacker._zhanYueCollecting) zhanYueDamagePool += finalAmount;
        // 封天：若被标记者对你造成伤害，封天效果立即结束
        if (attacker && attacker.fengTianMark && players[attacker.fengTianMark.by] === target) {
            attacker.fengTianMark = null; attacker.skillVoidTurn = false;
            log(`封天：${attacker.name} 对 ${target.name} 造成伤害，封天效果结束`);
        }
        // 程浩志·狂化：受到伤害时从牌堆获得一张【杀】
        kuangHuaOnDamaged(target);
        // 推碑：受到伤害后，本回合结束后让被跳过者获得额外回合并重制技能
        tuiBeiOnDamaged(target);
        // 投颂：对自己造成伤害 → 移志
        touSongYiZhi(target, attacker);
        target.damagedThisTurn = true;   // 搏烈蓄力判定用
        // 高伤害称号特效（角色造成的伤害：3 点 → 癫狂屠戮；4 点及以上 → 闪白 + 无双·万军取首）
        if (attacker) showDamageTitleEffect(target, finalAmount);
        if ((damageType === 'fire' || damageType === 'thunder') && chainedPlayers.has(target.id)) {
            chainedPlayers.delete(target.id);
            const others = players.filter(p => p.isAlive && chainedPlayers.has(p.id));
            others.forEach(p => chainedPlayers.delete(p.id));
            others.forEach(p => doDamage(p, finalAmount, damageType, attacker, false, undefined, dmgTag));
        }
        tryYangWei(target, attacker, dmgTag);
        if (target.hp <= 0) startDyingCheck(target);
    }

    // ===== SR华雄：耀武 / 揚威 =====
    function yaoWuTargets(owner) {
        return players.filter(p => p && p.isAlive && p.id !== owner.id && p.hand.length > 0);
    }
    function yaoWuCanUse(owner) {
        return !!(owner && owner.isAlive && hasSkill(owner, 'yaoWu') && yaoWuTargets(owner).length > 0);
    }
    async function yaoWuUse(owner) {
        if (!yaoWuCanUse(owner)) return false;
        const drawn = drawCard();
        if (drawn) owner.hand.push(drawn);
        log(`耀武：${owner.name} 摸一张牌`);
        refreshUI();
        const targets = yaoWuTargets(owner);
        if (!targets.length) return false;
        let other;
        if (owner.isHuman) {
            const picked = await requestHumanChoice('耀武：选择一名其他角色（其将随机一张手牌当【决斗】对你使用）',
                targets.map(p => ({ label: `${p.name}（手牌${p.hand.length}）`, value: p.id })), owner);
            other = targets.find(p => p.id === picked) || targets[0];
        } else {
            other = aiBestEnemy(owner, p => p && p.isAlive && p.id !== owner.id && p.hand.length > 0) || targets[0];
        }
        if (!other || !other.hand.length) return false;
        const idx = Math.floor(io.rng() * other.hand.length);
        const card = other.hand[idx];
        if (!card) return false;
        other.hand.splice(idx, 1);
        try { onCardLeaveHand(other, card); } catch (e) {}
        try { onMagneticCardLeaveHand(other, card); } catch (e) {}
        discardPile.push(card);
        const isRed = cardIsRed(card);
        log(`耀武：${other.name} 将【${card.suit}${card.point} ${card.name}】当【决斗】对 ${owner.name} 使用`);
        refreshUI();
        await resolveDuel(other, owner, { noShaId: other.id });
        if (isRed) {
            const c2 = drawCard();
            if (c2) other.hand.push(c2);
            log(`耀武：此【决斗】为红色，${other.name} 摸一张牌`);
            refreshUI();
        }
        return true;
    }
    async function yaoWuTurnStart(owner) {
        if (!yaoWuCanUse(owner)) return false;
        let yes = true;
        if (owner.isHuman) {
            yes = await requestHumanChoice('耀武：是否发动？（摸一张牌，令一名其他角色将随机一张手牌当【决斗】对你使用）', [
                { label: '发动', value: true }, { label: '不发动', value: false }
            ], owner);
            if (yes === undefined) yes = false;
        }
        if (!yes) return false;
        return await yaoWuUse(owner);
    }
    async function yaoWuActivateUI() {
        const cur = players[currentPlayerIndex];
        if (!cur || !cur.isHuman || !hasSkill(cur, 'yaoWu') || currentPhase !== '出牌阶段') return;
        if ((cur.yaoWuUsedThisTurn || 0) >= cur.hp) { log('耀武：本回合发动次数已达上限'); return; }
        if (!yaoWuCanUse(cur)) return;
        const ok = await yaoWuUse(cur);
        if (ok) cur.yaoWuUsedThisTurn = (cur.yaoWuUsedThisTurn || 0) + 1;
        refreshUI();
    }
    function tryYangWei(target, attacker, dmgTag) {
        if (dmgTag !== 'sha' && dmgTag !== 'duel') return;
        if (!target || !attacker) return;
        players.forEach(holder => {
            if (!holder || !holder.isAlive || !hasSkill(holder, 'yangWei')) return;
            if (holder.id === target.id) return;
            if (holder.yangWeiUsedThisTurn || holder._yangWeiBusy) return;
            holder.yangWeiUsedThisTurn = true;
            holder._yangWeiBusy = true;
            yangWeiTrigger(holder, target, attacker).then(() => { holder._yangWeiBusy = false; refreshUI(); })
                .catch(e => { holder._yangWeiBusy = false; console.error('揚威出错', e); });
        });
    }
    async function yangWeiTrigger(holder, target, attacker) {
        let yes = true;
        if (holder.isHuman) {
            yes = await requestHumanChoice('揚威：是否发动？（令一名角色加1点体力上限、回复1点体力、摸两张牌，本回合造成的伤害+1）', [
                { label: '发动', value: true }, { label: '不发动', value: false }
            ], holder);
            if (yes === undefined) yes = false;
        }
        if (!yes) return;
        const alive = players.filter(p => p && p.isAlive);
        let pick;
        if (holder.isHuman) {
            const picked = await requestHumanChoice('揚威：选择一名角色（加1点体力上限、回复1点体力、摸两张牌、本回合造成的伤害+1）',
                alive.map(p => ({ label: p.name, value: p.id })), holder);
            pick = alive.find(p => p.id === picked) || holder;
        } else {
            pick = holder.isAlive ? holder : alive[0];
        }
        if (!pick) return;
        pick.maxHp = (pick.maxHp || 0) + 1;
        pick.hp = Math.min(pick.maxHp, (pick.hp || 0) + 1);
        for (let i = 0; i < 2; i++) { const cc = drawCard(); if (cc) pick.hand.push(cc); }
        pick.damagePlusThisTurn = (pick.damagePlusThisTurn || 0) + 1;
        log(`揚威：${holder.name} 令 ${pick.name} 体力上限+1、回复1点体力、摸两张牌，本回合造成的伤害+1`);
        refreshUI();
        if (attacker && attacker.id === holder.id) {
            let yes2 = true;
            if (holder.isHuman) {
                yes2 = await requestHumanChoice('揚威：是否摸两张牌并对一名其他角色造成1点伤害？', [
                    { label: '发动', value: true }, { label: '不发动', value: false }
                ], holder);
                if (yes2 === undefined) yes2 = false;
            }
            if (!yes2) return;
            for (let i = 0; i < 2; i++) { const cc = drawCard(); if (cc) holder.hand.push(cc); }
            log(`揚威：${holder.name} 摸两张牌`);
            const others = players.filter(p => p && p.isAlive && p.id !== holder.id);
            if (!others.length) { refreshUI(); return; }
            let victim;
            if (holder.isHuman) {
                const picked = await requestHumanChoice('揚威：选择一名其他角色，对其造成1点伤害',
                    others.map(p => ({ label: p.name, value: p.id })), holder);
                victim = others.find(p => p.id === picked) || others[0];
            } else {
                victim = aiBestEnemy(holder, p => p && p.isAlive && p.id !== holder.id) || others[0];
            }
            if (victim) {
                log(`揚威：${holder.name} 对 ${victim.name} 造成1点伤害`);
                doDamage(victim, 1, 'normal', holder, true);
            }
        }
        refreshUI();
    }

    // ===== 老靳：揽士 / 死猎 / 反天 =====
    let _siLieQueue = [];
    let _siLieBusy = false;
    let _laoJinRefreshDepth = 0;

    function laoJinRefresh() {
        if (_laoJinRefreshDepth > 0) return;
        _laoJinRefreshDepth++;
        try {
            players.forEach(p => {
                if (!p || !p.isAlive) return;
                if (hasSkill(p, 'lanShi')) lanShiCheck(p);
                if (p._siLieSeen === null || p._siLieSeen === undefined) p._siLieSeen = p.maxHp;
                if (p._siLieSeen !== p.maxHp) { p._siLieSeen = p.maxHp; _siLieQueue.push(p); }
            });
            if (!_siLieBusy && _siLieQueue.length > 0) pumpSiLieQueue();
        } finally { _laoJinRefreshDepth--; }
    }

    function lanShiCheck(p) {
        if (!p || !p.isAlive || !hasSkill(p, 'lanShi') || p._lanShiBusy) return;
        if (p.lanShiRecTurn !== turnCounter) return;
        if (p.lanShiRecord === null || p.lanShiRecord === undefined) return;
        if (p.hand.length >= p.lanShiRecord) return;
        p.lanShiRecord = p.hand.length;
        p.lanShiCount = (p.lanShiCount || 0) + 1;
        p._lanShiBusy = true;
        lanShiTrigger(p).then(() => { p._lanShiBusy = false; refreshUI(); }).catch(e => { p._lanShiBusy = false; console.error('揽士出错', e); });
    }

    async function lanShiTrigger(p) {
        const n = p.lanShiCount || 1;
        log(`揽士：${p.name} 的手牌数低于记录（${p.lanShiRecord}），重新记录并发动（本回合第 ${n} 次）`);
        const others = players.filter(q => q.isAlive && q.id !== p.id);
        if (others.length > 0) {
            const withCards = others.filter(q => q.hand.length + getAllEquipCards(q).length > 0);
            const pool = withCards.length ? withCards : others;
            let target = null;
            if (p.isHuman) target = await pickTargetFor(p, pool, '揽士：选择一名角色获得其一张牌');
            else {
                target = aiBestEnemy(p, q => pool.indexOf(q) !== -1) || pool[0];
                if (target && gameMode === 'ai') {
                    aiDemoBusy = true;
                    try { await aiDemoChoice('揽士：选择一名角色获得其一张牌', pool.map(q => q.name), [target.name]).catch(() => {}); } finally { aiDemoBusy = false; }
                }
            }
            if (target) {
                await pickTargetCard(p, target, 'lanShi');
            }
            for (let i = 0; i < n; i++) { const c = drawCard(); if (c) p.hand.push(c); }
            log(`揽士：${p.name} 摸 ${n} 张牌`);
            if (target) {
                target.maxHp += 1;
                log(`揽士：${target.name} 体力上限 +1（当前 ${target.maxHp}）`);
            }
        }
        refreshUI();
    }

    function pumpSiLieQueue() {
        if (_siLieBusy) return;
        const changed = _siLieQueue.shift();
        if (!changed) return;
        _siLieBusy = true;
        (async () => {
            try {
                const holders = players.filter(q => q.isAlive && q.id !== changed.id && hasSkill(q, 'siLie'));
                for (const q of holders) {
                    if (!q.isAlive || !changed.isAlive) continue;
                    if (q.isHuman) {
                        const yes = await requestHumanChoice(`死猎：是否视为对 ${changed.name} 使用一张【杀】？`, [{ label: '发动', value: true }, { label: '不发动', value: false }]);
                        if (!yes) continue;
                    }
                    await laoJinSiLieUseSha(q, changed);
                }
            } catch (e) { console.error('死猎出错', e); }
            _siLieBusy = false;
            if (_siLieQueue.length > 0) pumpSiLieQueue();
        })();
    }

    function laoJinIsDamageCard(c) {
        return !!c && (c.name === '杀' || c.name === '火杀' || c.name === '雷杀' || c.name === '决斗' || c.name === '火攻' || c.name === '南蛮入侵' || c.name === '万箭齐发');
    }

    function laoJinGainCardsFromDeck(player, n, wantDamage) {
        let got = 0;
        for (let i = deckPile.length - 1; i >= 0 && got < n; i--) {
            const c = deckPile[i];
            if (laoJinIsDamageCard(c) === wantDamage) { deckPile.splice(i, 1); player.hand.push(c); got++; }
        }
        return got;
    }

    async function laoJinSiLieUseSha(holder, target) {
        if (!holder || !holder.isAlive || !target || !target.isAlive) return;
        const X = Math.abs((holder.maxHp || 0) - (target.maxHp || 0));
        const before = target.damageTakenCount || 0;
        log(`死猎：${holder.name} 视为对 ${target.name} 使用一张【杀】`);
        try {
            await resolveSha(holder, target, { name: '杀', suit: '', point: '', type: 'basic', virtual: true }, true, false, true);
        } catch (e) { console.error('死猎杀结算出错', e); }
        const dealt = (target.damageTakenCount || 0) > before;
        if (X > 0) {
            const got = laoJinGainCardsFromDeck(holder, Math.min(X, 7), !dealt);
            log(`死猎：${dealt ? '造成伤害' : '未造成伤害'}，${holder.name} 获得 ${got} 张${dealt ? '非伤害牌' : '伤害牌'}`);
            refreshUI();
        }
    }

    function fanTianPointValue(card) {
        if (!card) return 0;
        const p = String(card.point || '').toUpperCase();
        if (p === 'A') return 1;
        if (p === 'J') return 11;
        if (p === 'Q') return 12;
        if (p === 'K') return 13;
        const n = parseInt(p, 10);
        return isNaN(n) ? 0 : n;
    }

    // 拼点结果展示：两张拼点牌 + 赢/没赢，暂停游戏 1 秒（随 AI 倍速缩短）
    async function showPinDianResult(target, card, top, won) {
        const modal = document.createElement('div');
        modal.className = 'response-modal pin-dian-result';
        modal.style.pointerEvents = 'none';
        const cls = c => (c && (c.suit || '') + (c.point || '') + ' ' + (c.name || '')).trim();
        modal.innerHTML = `<h3>反天 · 拼点</h3>
            <div class="pin-dian-cards">
                <div class="response-card pin-dian-card">${target.name}：${cls(card)}</div>
                <div class="pin-dian-vs">VS</div>
                <div class="response-card pin-dian-card">牌堆顶：${cls(top)}</div>
            </div>
            <p class="pin-dian-verdict ${won ? 'win' : 'lose'}">${winOrLoseText(won)}</p>`;
        document.body.appendChild(modal);
        pauseGame();
        try {
            await new Promise(r => setTimeout(r, 1000));
        } finally {
            modal.remove();
            resumeGame();
        }
    }
    function winOrLoseText(won) { return won ? '拼点：赢' : '拼点：没赢'; }

    async function fanTianTry(user, target) {
        if (!user || !target || user.id === target.id || !target.isAlive || !hasSkill(target, 'fanTian')) return false;
        if (target._fanTianBusy) return false;
        target._fanTianBusy = true;
        let canceled = false;
        try {
            while (target.isAlive && target.hand.length > 0 && deckPile.length > 0) {
                let card = null;
                if (target.isHuman) {
                    // 手牌式选牌界面：点击一张手牌作为拼点牌
                    const picked = await requestHumanMultiSelect(target, target.hand.slice(), 1, '反天：选择一张手牌与牌堆顶的牌拼点');
                    card = (picked && picked.length) ? picked[0] : null;
                    if (!card || target.hand.indexOf(card) === -1) break;
                } else {
                    card = target.hand.reduce((best, c) => (fanTianPointValue(c) > fanTianPointValue(best) ? c : best), target.hand[0]);
                    if (gameMode === 'ai' && card) {
                        aiDemoBusy = true;
                        try { await aiDemoChoiceCard('反天：选择一张手牌与牌堆顶的牌拼点', target.hand.slice(), card).catch(() => {}); } finally { aiDemoBusy = false; }
                    }
                }
                if (deckPile.length === 0) break;
                const ci = target.hand.indexOf(card);
                if (ci !== -1) target.hand.splice(ci, 1);
                discardPile.push(card); recordDiscard(target, card);
                const top = drawCard();
                if (!top) { target.hand.push(card); break; }
                discardPile.push(top); recordDiscard(target, top);
                const myPt = fanTianPointValue(card), topPt = fanTianPointValue(top);
                log(`反天：${target.name} 的 ${card.suit || ''}${card.point || ''}${card.name} 与牌堆顶 ${top.suit || ''}${top.point || ''}${top.name} 拼点（${myPt} vs ${topPt}）`);
                refreshUI();
                await showPinDianResult(target, card, top, myPt > topPt);
                if (myPt > topPt) {
                    canceled = true;
                    log(`反天：${target.name} 拼点获胜，取消 ${user.name} 的目标`);
                    doDamage(user, 1, 'normal', target);
                    break;
                } else {
                    log(`反天：${target.name} 拼点未胜，受到 ${user.name} 的 1 点伤害`);
                    doDamage(target, 1, 'normal', user);
                    if (!target.isAlive || !user.isAlive) break;
                    // 只有拼点真正输了（点数小于牌堆顶）才能继续重复此流程；平局不算输，受到伤害后结束
                    if (myPt >= topPt) break;
                    let cont = true;
                    if (target.isHuman) cont = await requestHumanChoice('反天：是否继续此流程？', [{ label: '继续拼点', value: true }, { label: '结束', value: false }]);
                    if (!cont) break;
                }
            }
        } finally { target._fanTianBusy = false; }
        refreshUI();
        return canceled;
    }

    // ===== AI 基础评估层（所有武将 AI 共用）=====
    function aiIsFriend(a, b) { return !!a && !!b && (a.id === b.id || a.identity === b.identity); }
    function aiIsEnemy(a, b) { return !!a && !!b && a.id !== b.id && a.identity !== b.identity; }
    function aiAliveOthers(player) { return players.filter(p => p && p.isAlive && p.id !== player.id); }
    function aiAliveFriends(player) { return aiAliveOthers(player).filter(p => aiIsFriend(player, p)); }
    function aiAliveEnemies(player) { return aiAliveOthers(player).filter(p => aiIsEnemy(player, p)); }
    // 牌的保留价值：弃牌/留牌/拿牌时判断一张牌值不值
    function aiCardValue(c) {
        if (!c) return 0;
        const n = c.name || '';
        if (n === '桃') return 100;
        if (n === '闪') return 75;
        if (n === '无懈可击') return 70;
        if (n === '无中生有') return 68;
        if (n === '酒') return 55;
        if (SHA_NAMES.includes(n)) return 50;
        if (n === '决斗') return 45;
        if (n === '顺手牵羊' || n === '过河拆桥') return 42;
        if (n === '五谷丰登' || n === '桃园结义') return 40;
        if (n === '乐不思蜀' || n === '兵粮寸断') return 32;
        if (n === '铁索连环') return 30;
        if (c.type === 'equip') return 30;
        if (c.type === 'trick') return 25;
        return 10;
    }
    // 角色威胁度：残血、手牌多、装备多的敌人更值得优先处理
    function aiThreatOf(t) {
        if (!t || !t.isAlive) return -999;
        let s = 0;
        s += Math.max(0, t.maxHp - t.hp) * 6;
        s += t.hand.length * 2.5;
        s += Object.values(t.equipment || {}).filter(Boolean).length * 5;
        s += (t.maxHp || 1);
        return s;
    }
    function aiBestEnemy(player, filter) {
        let best = null, sc = -Infinity;
        aiAliveEnemies(player).forEach(e => {
            if (filter && !filter(e)) return;
            const v = aiThreatOf(e);
            if (v > sc) { sc = v; best = e; }
        });
        return best;
    }

    function aiWantsWuxie(aiPlayer, trickName, target, user, trickEffect, wuxieCount) {
        if (trickName === '闪电' || trickName === '铁索连环') return false;
        const sameCamp = (aiPlayer.identity === target.identity);
        // 是否希望这张锦囊最终生效：对友方要看是否正面效果，对敌方的目标要看是否负面效果
        const wantResolve = sameCamp ? (trickEffect === 'positive') : (trickEffect === 'negative');
        const odd = ((wuxieCount || 0) % 2 === 1);   // 已经被无懈了一次
        if (wantResolve) return odd;                 // 想让它生效，只有在被无懈抵消时才补无懈
        return !odd;                                 // 不想让它生效，只有在它正常生效时才打无懈
    }

    function getUsableWuxie(player) { return player.hand.filter(c => (c.name === '无懈可击' || (c.isFu && c.fu === '无懈可击')) && canUseAsOriginal(player, c)); }
    // 万叶：小白被其他角色指定为目标时触发
    function triggerWanYe(xiaoBai, other) {
        return new Promise((resolve) => {
            log(`万叶：${xiaoBai.name} 与 ${other.name} 互相选牌`);
            // 双方各自选任意张
            const askSelect = (p) => new Promise(res => {
                if (p.isHuman) {
                    // 走统一询问（联机/单机同一条路）：多选任意张，取消=一张不选
                    const pool = p.hand.slice();
                    requestHumanMultiSelect(p, pool, pool.length, `万叶：${p.name} 选择要保留的手牌（未选中的将被弃置）`, true)
                        .then(sel => res(Array.isArray(sel) ? sel : []));
                    return;
                } else {
                    // AI 选保留牌
                    if (p.id === xiaoBai.id) {
                        // 小白：血量 + 护甲 > 1 或手牌 > 8 → 全部重铸；否则保留桃和闪
                        if (p.hp + (p.armor || 0) > 1 || p.hand.length > 8) { res([]); return; }
                        res(p.hand.filter(c => c.name === '桃' || c.name === '闪'));
                    } else {
                        // 戴维：涛进前 → 重铸能用的手牌、保留不能用的手牌；涛进后反过来
                        if (hasSkill(p, 'taoJin')) {
                            const _taoJinBefore = !p.taoJinUsedThisTurn;
                            res(p.hand.filter(c => _taoJinBefore ? daiweiCannotUseNow(c) : !daiweiCannotUseNow(c)));
                            return;
                        }
                        // 对方：血量低（≤2）→ 保留桃和闪；否则保留能用的牌、不保留无法使用的牌
                        if (p.hp <= 2) { res(p.hand.filter(c => c.name === '桃' || c.name === '闪')); return; }
                        const _foes = players.filter(q => q.isAlive && q.id !== p.id);
                        res(p.hand.filter(c => aiLeBaiUsableNow(p, c, _foes)));
                    }
                }
            });
            askSelect(xiaoBai).then(xbChosen => {
                askSelect(other).then(async otChosen => {
                    if (gameMode === 'ai' && !xiaoBai.isHuman) {
                        aiDemoBusy = true;
                        await aiDemoWanYe(xiaoBai, other, xbChosen, otChosen).catch(() => {});
                        aiDemoBusy = false;
                    }
                    let _wanYeAfter = Promise.resolve();
                    try {
                        // 弃置未选中的，各摸等量
                        const xbUnchosen = xiaoBai.hand.filter(c => !xbChosen.includes(c));
                        const otUnchosen = other.hand.filter(c => !otChosen.includes(c));
                        xbUnchosen.forEach(c => { const i = xiaoBai.hand.indexOf(c); if (i !== -1) { xiaoBai.hand.splice(i, 1); discardPile.push(c); recordDiscard(xiaoBai, c); onMagneticCardLeaveHand(xiaoBai, c); onCardLeaveHand(xiaoBai, c); } });
                        otUnchosen.forEach(c => { const i = other.hand.indexOf(c); if (i !== -1) { other.hand.splice(i, 1); discardPile.push(c); recordDiscard(other, c); onMagneticCardLeaveHand(other, c); onCardLeaveHand(other, c); } });
                        for (let i = 0; i < xbUnchosen.length; i++) { const c = drawCard(); if (c) xiaoBai.hand.push(c); }
                        for (let i = 0; i < otUnchosen.length; i++) { const c = drawCard(); if (c) other.hand.push(c); }
                        log(`万叶：${xiaoBai.name} 弃${xbUnchosen.length}摸${xbUnchosen.length}，${other.name} 弃${otUnchosen.length}摸${otUnchosen.length}`);
                        // 若小白选中数 ≤ 对方 → 小白摸一张 + 对方判定区加竹
                        if (xbChosen.length <= otChosen.length) {
                            const c = drawCard(); if (c) xiaoBai.hand.push(c);
                            other.judgeArea.push(createZhu());
                            log(`万叶：${xiaoBai.name} 摸一张，${other.name} 判定区获得【竹】`);
                        }
                        // 若小白没有保留任何手牌，可移动一次【翠竹剑】
                        if (xbChosen.length === 0 && hasSkill(xiaoBai, 'feiHua')) {
                            const _cuiSrc = findCuiZhuJianSource();
                            if (_cuiSrc) {
                                log(`万叶：${xiaoBai.name} 未保留手牌，移动一次【翠竹剑】`);
                                _wanYeAfter = moveCuiZhuJianByFeiHua(xiaoBai, _cuiSrc);
                            }
                        }
                    } catch (e) {
                        console.error('wanYe error', e);
                        log(`万叶：结算异常（${e && e.message ? e.message : e}）`);
                    }
                    _wanYeAfter.then(() => { refreshUI(); resolve(); });   // 关键：必须 resolve，否则 onTargeted 后的原牌结算会被卡住
                });
            });
        });
    }
    // 统一"指定目标"入口。所有指向性牌/锦囊在确定目标后调用。
    // 返回 Promise。
    function onTargeted(user, target, sourceName, sourceCard) {
        return new Promise((resolve) => {
            const tasks = [];
            // 覆海：郭策使用牌指定有「平定」标记的角色为目标时摸一张
            fuHaiTryDraw(user, target);
            // 异沈烬：神摄 / 神旋 / 神粘
            shenSheOnTargeted(user, target);
            shenXuanOnTargeted(user, target);
            shenZhanTry(user, target, sourceName, sourceCard);
            // 万叶：小白被其他角色指定为目标
            const xb = findSkillHolder('wanYe');
            if (xb && target.id === xb.id && user.id !== xb.id) {
                tasks.push(() => triggerWanYe(xb, user));
            }
            // 孙悟空·金睛：被其他角色指定为目标时观看其手牌并展示一张
            if (target && user && target.id !== user.id && hasSkill(target, 'jinJing')) {
                tasks.push(() => jinJingOnTargeted(target, user));
            }
            // 翠竹剑：拥有者每回合第一次指定目标
            if (user.equipment.weapon && user.equipment.weapon.name === '翠竹剑' && !user.cuiZhuTriggeredThisTurn) {
                tasks.push(() => {
                    user.cuiZhuTriggeredThisTurn = true;
                    const userZhu = user.judgeArea.filter(c => c.isZhu).length;
                    const targetZhu = target.judgeArea.filter(c => c.isZhu).length;
                    if (userZhu > targetZhu) {
                        target.judgeArea.push(createZhu());
                        log(`翠竹剑：${user.name}（竹${userZhu}）> ${target.name}（竹${targetZhu}），竹置入 ${target.name} 判定区`);
                    } else {
                        user.judgeArea.push(createZhu());
                        log(`翠竹剑：${user.name}（竹${userZhu}）≤ ${target.name}（竹${targetZhu}），竹置入 ${user.name} 判定区`);
                    }
                    refreshUI();
                    return Promise.resolve();
                });
            }
            // 未来其他"被指定时触发"的技能，加在这里
            // 依次执行
            let i = 0;
            const next = () => {
                if (i >= tasks.length) { resolve(); return; }
                const t = tasks[i++];
                t().then(() => next());
            };
            next();
        });
    }

    function askWuxie(trickName, target, user, trickEffect) {
        // 反天：老靳被角色指定为唯一目标时，可与牌堆顶的牌拼点（赢则取消目标）
        const _ftPromise = (target && user && target.id !== user.id && target.isAlive && hasSkill(target, 'fanTian') && ['决斗', '火攻', '顺手牵羊', '过河拆桥', '乐不思蜀', '兵粮寸断', '借刀杀人'].indexOf(trickName) !== -1) ? fanTianTry(user, target) : Promise.resolve(false);
        // 搏烈：在锦囊结算前询问是否令其无效（等效于"被无懈可击"）
        return _ftPromise.then(_ftWin => {
            if (_ftWin) { log(`反天：${target.name} 取消了【${trickName}】的目标`); fanTianDeferredDrop(user); return 'fanTianCanceled'; }
            fanTianDeferredFlush(user);
            return boLieTryNegateCard(trickName, user);
        }).then(negatedByBoLie => {
            if (negatedByBoLie === 'fanTianCanceled') return true;
            if (negatedByBoLie) { log(`搏烈：【${trickName}】对 ${target.name} 无效`); return true; }
            return new Promise((resolve) => {
                let wuxieCount = 0;
            const userLabel = user ? user.name : '系统';
            const askRound = () => {
                const candidates = players.filter(p => p.isAlive && getUsableWuxie(p).length > 0 && !fuHaiBlocksResponse(p, user) && !taoJinBlocksResponse(p, user) && !p._jueYanNoResponse && !(user && hasSkill(user, 'jiQiao') && p.id !== user.id));
                if (candidates.length === 0) { finish(); return; }
                let i = 0;
                const nextCandidate = () => {
                    if (i >= candidates.length) { finish(); return; }
                    const p = candidates[i++];
                    const promptText = wuxieCount === 0 ? `${userLabel} 对 ${target.name} 使用【${trickName}】，是否打出【无懈可击】？` : `是否对【${trickName}】打出【无懈可击】反制？`;
                    const decide = p.isHuman ? requestHumanResponse(p, ['无懈可击'], promptText, true) : Promise.resolve(aiWantsWuxie(p, trickName, target, user, trickEffect, wuxieCount) ? aiAutoResponse(p, ['无懈可击'], true) : null);
                    decide.then(card => {
                        if (card) { wuxieCount++; log(`${p.name} 对【${trickName}】打出【无懈可击】`); refreshUI(); gameSetTimeout(askRound, 400); }
                        else { nextCandidate(); }
                    });
                };
                nextCandidate();
            };
            const finish = () => { if (wuxieCount % 2 === 1) { log(`【${trickName}】对 ${target.name} 无效（被无懈可击）`); resolve(true); } else { resolve(false); } };
            askRound();
            });
        });
    }

    // requiredNames: 字符串或数组；isWuxie: 是否是无懈可击询问（赋牌名也算无懈）
    function requestHumanResponse(player, requiredNames, reason, isWuxie) {
        if (fastSimMode) return Promise.resolve(null);
        const names = Array.isArray(requiredNames) ? requiredNames : [requiredNames];
        // 注意：这里不直接接 io.askOverride —— 先走"极剿是否发动"的分支，
        // 极剿用 requestHumanChoice（有接缝），最终出闪走 requestHumanResponseNormal（有接缝）。
        // 极剿（被动·当闪）：被要求出【闪】时询问是否发动
        if (names.includes('闪') && player && player.isAlive && hasSkill(player, 'jiJiao') && !player.jiJiaoUsedThisTurn && player.hand.length > 0) {
            const atkName = currentShanAttacker ? currentShanAttacker.name : '使用者';
            return requestHumanChoice(`极剿：是否发动？（将一张手牌当作【闪】打出，并弃置 ${atkName} 两张牌）`, [{ label: '发动极剿', value: true }, { label: '正常出闪/不出', value: false }]).then(yes => {
                if (!yes) return requestHumanResponseNormal(player, names, reason, isWuxie);
                return requestJiJiaoShan(player, names, reason, isWuxie);
            });
        }
        return requestHumanResponseNormal(player, names, reason, isWuxie);
    }

    // 极剿·当闪：任选一张手牌当作【闪】打出
    // 极剿·当闪：把某张手牌当作【闪】打出（从 requestJiJiaoShan 里抽出来，方便无头引擎复用）
    function applyJiJiaoShan(player, chosen) {
        if (!chosen) return null;
        const realIdx = player.hand.indexOf(chosen);
        if (realIdx !== -1) { player.hand.splice(realIdx, 1); discardPile.push(chosen); recordDiscard(player, chosen); onMagneticCardLeaveHand(player, chosen); onCardLeaveHand(player, chosen); }
        player.jiJiaoUsedThisTurn = true;
        player.jiJiaoTotal = (player.jiJiaoTotal || 0) + 1;
        log(`极剿：${player.name} 将【${chosen.name}】当作【闪】打出`);
        // 当闪打出：弃置【杀】的使用者两张牌
        const atk = currentShanAttacker;
        if (atk && atk.isAlive && atk.id !== player.id) {
            let n = 0;
            while (n < 2 && atk.hand.length > 0) {
                let ai = Math.floor(io.rng() * atk.hand.length);
                { let hi = 0; atk.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(atk.hand[hi])) hi = k; }); ai = hi; }
                const gone = atk.hand.splice(ai, 1)[0];
                discardPile.push(gone); recordDiscard(atk, gone); onCardLeaveHand(atk, gone);
                log(`极剿：弃置 ${atk.name} 的一张牌（${gone.name}）`);
                n++;
            }
            if (n === 0) log(`极剿：${atk.name} 没有手牌可弃`);
        }
        // 同点数 → 视为未发动过
        if (player.hand.some(c => c.point === chosen.point)) {
            player.jiJiaoUsedThisTurn = false;
            log('极剿：手牌中还有同点数的牌 → 视为未发动过');
        }
        jiJiaoAftermath(player);   // 失效则回复1点体力（内部会做明荡检查）
        quanKongAfterPlay(player, chosen);
        refreshUI();
        return chosen;
    }

    function requestJiJiaoShan(player, names, reason, isWuxie) {
        // 接缝：外部接管（联机/无头引擎）
        if (io.askOverride) {
            return io.askOverride('pickOwnCard', {
                player, reason: '极剿：选择一张手牌当作【闪】打出', options: player.hand.slice()
            }).then(chosen => {
                if (!chosen) return requestHumanResponseNormal(player, names, reason, isWuxie);
                return applyJiJiaoShan(player, chosen);
            });
        }
        return new Promise((resolve) => {
            pauseGame();
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>极剿：选择一张手牌当作【闪】打出</h3><div class="response-cards">`;
            player.hand.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => {
                el.addEventListener('click', () => {
                    const chosen = player.hand[parseInt(el.dataset.idx)];
                    if (!chosen) { cleanup(); resumeGame(); resolve(null); return; }
                    applyJiJiaoShan(player, chosen);
                    cleanup(); resumeGame(); resolve(chosen);
                });
            });
            const cancel = document.createElement('button');
            cancel.textContent = '取消（改为正常出闪）';
            cancel.onclick = () => { cleanup(); resumeGame(); requestHumanResponseNormal(player, names, reason, isWuxie).then(c => resolve(c)); };
            modal.appendChild(cancel);
            document.body.appendChild(modal);
        });
    }

    // 打出响应牌（闪/杀/无懈…）：移出手牌 → 进弃牌堆 → 各种钩子
    // 注意：这个逻辑必须独立于弹窗点击回调，否则服务端（io.askOverride）接管时会漏掉状态变更
    function applyPlayedResponseCard(player, chosen) {
        if (!chosen) return null;
        const realIdx = player.hand.indexOf(chosen);
        if (realIdx !== -1) {
            player.hand.splice(realIdx, 1);
            discardPile.push(chosen);
            recordDiscard(player, chosen);
            onMagneticCardLeaveHand(player, chosen);
            onCardLeaveHand(player, chosen);
        }
        quanKongAfterPlay(player, chosen);   // 權空：打出牌也触发（含回合外打出【闪】）
        return chosen;
    }

    function requestHumanResponseNormal(player, names, reason, isWuxie) {
        // 接缝：外部接管（联机/无头引擎），options 先算好再交出去
        if (io.askOverride) {
            const opts = (!player || !player.isAlive) ? [] : player.hand.filter(c => {
                if (!canUseAsOriginal(player, c)) return false;
                if (names.includes(c.name)) return true;
                if (c.isFu && c.fu && names.includes(c.fu)) return true;
                return false;
            });
            return io.askOverride('response', { player, names, reason, isWuxie, options: opts })
                .then(v => applyPlayedResponseCard(player, v));
        }
        return new Promise((resolve) => {
            if (!player || !player.isAlive) { resolve(null); return; }
            const options = player.hand.filter(c => {
                if (!canUseAsOriginal(player, c)) return false;
                if (names.includes(c.name)) return true;
                if (c.isFu && c.fu && names.includes(c.fu)) return true;
                return false;
            });
            if (options.length === 0) { resolve(null); return; }
            pauseGame();
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${prefix}${reason}</h3><p>请选择一张牌打出（或放弃）</p><div class="response-cards">`;
            options.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}${c.magnetic ? ' 🧲' : ''}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => {
                el.addEventListener('click', () => {
                    const idx = parseInt(el.dataset.idx);
                    const chosen = applyPlayedResponseCard(player, options[idx]);
                    cleanup(); resumeGame(); resolve(chosen);
                });
            });
            const skipBtn = document.createElement('button');
            skipBtn.textContent = '放弃';
            skipBtn.onclick = () => { cleanup(); resumeGame(); resolve(null); };
            modal.appendChild(skipBtn);
            document.body.appendChild(modal);
        });
    }

    // 濒死询问（接缝）：单机走下面原版弹窗；联机由 io.askOverride('dying', ...) 接管
    // 返回 'tao' | 'jiu' | 'giveup'
    function requestHumanDying(player) {
        if (fastSimMode) return Promise.resolve('giveup');
        if (io.askOverride) return io.askOverride('dying', { player });
        return new Promise((resolve) => {
            pauseGame();
            dyingModalActive = true;   // 濒死弹窗出现 → 屏蔽其他弹窗
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const modal = document.createElement('div');
            modal.className = 'dying-modal';
            modal.innerHTML = `<h3>${prefix}你进入濒死状态！</h3><p>当前体力: ${player.hp}</p>`;
            const hasTao = player.hand.some(c => c.name === '桃' && canUseAsOriginal(player, c));
            const hasJiu = player.hand.some(c => c.name === '酒' && canUseAsOriginal(player, c));
            const close = (val) => { modal.remove(); resumeGame(); endDyingModal(); resolve(val); };
            const taoBtn = document.createElement('button');
            taoBtn.textContent = '使用桃回复1体力'; taoBtn.disabled = !hasTao;
            taoBtn.onclick = () => close('tao');
            const jiuBtn = document.createElement('button');
            jiuBtn.textContent = '使用酒回复1体力'; jiuBtn.disabled = !hasJiu;
            jiuBtn.onclick = () => close('jiu');
            const skipBtn = document.createElement('button');
            skipBtn.textContent = '放弃'; skipBtn.onclick = () => close('giveup');
            modal.appendChild(taoBtn); modal.appendChild(jiuBtn); modal.appendChild(skipBtn);
            document.body.appendChild(modal);
        });
    }

    function requestHumanShow(player, reason) {
        if (fastSimMode) return Promise.resolve(null);
        if (io.askOverride) return io.askOverride('show', { player, reason });
        return new Promise((resolve) => {
            if (dyingModalActive) { pendingModalQueue.push(() => requestHumanShow(player, reason).then(resolve)); return; }
            if (!player || !player.isAlive || player.hand.length === 0) { resolve(null); return; }
            pauseGame();
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const options = player.hand.slice();
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${prefix}${reason}</h3><p>请选择一张手牌展示</p><div class="response-cards">`;
            options.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}${c.magnetic ? ' 🧲' : ''}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => { el.addEventListener('click', () => { const idx = parseInt(el.dataset.idx); cleanup(); resumeGame(); resolve(options[idx]); }); });
            document.body.appendChild(modal);
        });
    }

    // 从手牌弃置一张（火攻等）：同样必须独立于弹窗回调
    function applyDiscardFromHand(player, chosen) {
        if (!chosen) return null;
        const realIdx = player.hand.indexOf(chosen);
        if (realIdx !== -1) {
            player.hand.splice(realIdx, 1);
            discardPile.push(chosen);
            recordDiscard(player, chosen);
            onMagneticCardLeaveHand(player, chosen);
            onCardLeaveHand(player, chosen);
        }
        return chosen;
    }

    function requestHumanDiscard(player, options, reason) {
        // 接缝：外部接管（联机/无头引擎）
        if (io.askOverride) return io.askOverride('discardFromHand', { player, options, reason })
            .then(v => applyDiscardFromHand(player, v));
        return new Promise((resolve) => {
            if (!player || !player.isAlive || options.length === 0) { resolve(null); return; }
            pauseGame();
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${prefix}${reason}</h3><p>请选择一张手牌弃置（或放弃）</p><div class="response-cards">`;
            options.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}${c.magnetic ? ' 🧲' : ''}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => {
                el.addEventListener('click', () => {
                    const idx = parseInt(el.dataset.idx);
                    const chosen = applyDiscardFromHand(player, options[idx]);
                    cleanup(); resumeGame(); resolve(chosen);
                });
            });
            const skipBtn = document.createElement('button');
            skipBtn.textContent = '放弃';
            skipBtn.onclick = () => { cleanup(); resumeGame(); resolve(null); };
            modal.appendChild(skipBtn);
            document.body.appendChild(modal);
        });
    }

    function requestHumanMultiSelect(player, options, count, reason, any, max) {
        if (fastSimMode) return Promise.resolve(null);
        if (io.askOverride) return io.askOverride('multiSelect', { player, options, count, reason, any: !!any, max: max || 0 });
        return new Promise((resolve) => {
            if (dyingModalActive) { pendingModalQueue.push(() => requestHumanMultiSelect(player, options, count, reason).then(resolve)); return; }
            if (!player || options.length < count) { resolve(null); return; }
            pauseGame();
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${prefix}${reason}</h3><p>请选择 ${count} 张牌</p><div class="response-cards">`;
            options.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}${c.magnetic ? ' 🧲' : ''}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const chosen = [];
            const cleanup = () => { modal.remove(); };
            const cards = modal.querySelectorAll('.response-card');
            cards.forEach(el => {
                el.addEventListener('click', () => {
                    const idx = parseInt(el.dataset.idx);
                    const card = options[idx];
                    const pos = chosen.indexOf(card);
                    if (pos === -1) { if (chosen.length < count) { chosen.push(card); el.classList.add('multi-selected'); } }
                    else { chosen.splice(pos, 1); el.classList.remove('multi-selected'); }
                    if (chosen.length === count) { setTimeout(() => { cleanup(); resumeGame(); resolve(chosen.slice()); }, 200); }
                });
            });
            const cancelBtn = document.createElement('button');
            cancelBtn.textContent = '取消';
            cancelBtn.onclick = () => { cleanup(); resumeGame(); resolve(null); };
            modal.appendChild(cancelBtn);
            document.body.appendChild(modal);
        });
    }

    function requestHumanChoice(title, options, player) {
        if (fastSimMode) return Promise.resolve(undefined);
        // player：这条询问由谁回答（联机据此路由；不传=当前回合玩家）
        if (io.askOverride) return io.askOverride('choice', { title, options, player: player || null });
        return new Promise((resolve) => {
            if (dyingModalActive) { pendingModalQueue.push(() => requestHumanChoice(title, options).then(resolve)); return; }
            pauseGame();
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${title}</h3><div class="response-cards">`;
            options.forEach((opt, i) => { html += `<div class="response-card" data-idx="${i}">${opt.label}</div>`; });
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => { el.addEventListener('click', () => { const idx = parseInt(el.dataset.idx); cleanup(); resumeGame(); resolve(options[idx].value); }); });
            const cancelBtn = document.createElement('button');
            cancelBtn.textContent = '取消';
            cancelBtn.onclick = () => { cleanup(); resumeGame(); resolve(undefined); };
            modal.appendChild(cancelBtn);
            document.body.appendChild(modal);
        });
    }

    function requestHumanNumber(title, min, max, player) {
        if (fastSimMode) return Promise.resolve(min || 0);
        // player：这条询问由谁回答（联机据此路由；不传=当前回合玩家）
        if (io.askOverride) return io.askOverride('number', { title, min, max, player: player || null });
        return new Promise((resolve) => {
            if (dyingModalActive) { pendingModalQueue.push(() => requestHumanNumber(title, min, max, player).then(resolve)); return; }
            pauseGame();
            const modal = document.createElement('div');
            modal.className = 'response-modal';
            let html = `<h3>${title}</h3><p>选择数量（${min}~${max}）</p><div class="response-cards">`;
            for (let i = min; i <= max; i++) { html += `<div class="response-card" data-num="${i}">${i}</div>`; }
            html += `</div>`;
            modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => { el.addEventListener('click', () => { const n = parseInt(el.dataset.num); cleanup(); resumeGame(); resolve(n); }); });
            const cancelBtn = document.createElement('button');
            cancelBtn.textContent = '取消';
            cancelBtn.onclick = () => { cleanup(); resumeGame(); resolve(0); };
            modal.appendChild(cancelBtn);
            document.body.appendChild(modal);
        });
    }

    // requiredNames 支持赋牌名；返回实际打出的牌
    function aiAutoResponse(player, requiredNames, isWuxie) {
        const names = Array.isArray(requiredNames) ? requiredNames : [requiredNames];
        // 优先用本身牌名匹配的
        let idx = player.hand.findIndex(c => names.includes(c.name) && canUseAsOriginal(player, c));
        if (idx === -1) idx = player.hand.findIndex(c => c.isFu && c.fu && names.includes(c.fu) && canUseAsOriginal(player, c));
        if (idx === -1) return null;
        const card = player.hand.splice(idx, 1)[0];
        discardPile.push(card);
        recordDiscard(player, card);
        onMagneticCardLeaveHand(player, card);
        onCardLeaveHand(player, card);
        quanKongAfterPlay(player, card);   // 權空：打出牌也触发（含回合外打出【闪】）
        return card;
    }

    // 權空（打出路径）：先用旧类别判定触发，再更新"上一张类别"
    function quanKongAfterPlay(player, card) {
        if (!player) return;
        // 狸逝冥：渭水（打出牌也算使用牌）
        weiShuiOnUse(player);
        if (!hasSkill(player, 'quanKong')) return;
        quanKongOnPlayed(player, card);
        player.lastUsedType = card ? card.type : null;
    }

    function askResponse(player, requiredNames, reason) {
        const _rn = Array.isArray(requiredNames) ? requiredNames : [requiredNames];
        let base;
        if (player.isHuman) {
            base = requestHumanResponse(player, requiredNames, reason);
        } else {
            // 陈中江 AI：回合外被要求出【闪】时，优先发动【极剿】（把一张手牌当【闪】打出）
            if (_rn.includes('闪') && hasSkill(player, 'jiJiao') && !player.jiJiaoUsedThisTurn && player.hand.length > 0) {
                const chosen = player.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b))[0];
                const run = () => (player.isAlive ? applyJiJiaoShan(player, chosen) : null);
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    base = aiDemoChoice('极剿：是否发动？（将一张手牌当作【闪】打出）', ['发动极剿', '正常出闪/不出'], ['发动极剿']).catch(() => {}).then(() => { aiDemoBusy = false; return run(); });
                } else base = Promise.resolve(run());
            } else {
                base = Promise.resolve(aiAutoResponse(player, requiredNames));
            }
        }
        return base.then(card => {
            if (!card) return null;
            // 搏烈：令打出的【闪】无效（该杀随即生效）
            if (card.name === '闪') {
                return boLieTryNegateCard('闪', player).then(neg => {
                    if (!neg) return card;
                    log(`搏烈：${player.name} 打出的【闪】被无效，无法抵挡`);
                    return null;
                });
            }
            return card;
        });
    }

    function getShaDamageType(shaName) { if (shaName === '火杀') return 'fire'; if (shaName === '雷杀') return 'thunder'; return 'normal'; }

    function getDiscardPriorityCards(player, count) {
        const result = [];
        const pool = player.hand.slice();
        for (let i = pool.length - 1; i >= 0 && result.length < count; i--) { const c = pool[i]; if (c.name !== '闪' && c.name !== '桃' && !result.includes(c)) { result.push(c); } }
        for (let i = pool.length - 1; i >= 0 && result.length < count; i--) { const c = pool[i]; if (c.name === '闪' && !result.includes(c)) { result.push(c); } }
        for (let i = pool.length - 1; i >= 0 && result.length < count; i--) { const c = pool[i]; if (c.name === '桃' && !result.includes(c)) { result.push(c); } }
        return result;
    }

    function discardHandCards(player, cards, isUseOrPlay) {
        cards.forEach(c => { const idx = player.hand.indexOf(c); if (idx !== -1) { player.hand.splice(idx, 1); discardPile.push(c); recordDiscard(player, c); if (!isUseOrPlay) { onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); } } });
        if (cards && cards.length > 0) fengTianCheck(player, 'discard');   // 封天：首次弃牌
        // 水戒（涛进）：你弃置牌时，视为对所有手牌数不大于弃牌数的角色使用一张无距离限制的杀
        if (cards && cards.length > 0 && player.isAlive && hasSkill(player, 'taoJin')) {
            try { daiweiShuiJieOnDiscard(player, cards.length).catch(e => console.error('水戒结算出错', e)); }
            catch (e) { console.error('水戒触发异常', e); }
        }
    }

    // 文澜判定
    function wenLanCheck(player, pair) {
        const [a, b] = pair;
        // 判定：两张都是赋 且 满足（赋=赋 / 赋=原 / 原=原）
        let matched = false;
        if (a.isFu && b.isFu) {
            if (a.fuName && b.fuName && a.fuName === b.fuName) matched = true;
            else if (a.fuName && b.origName && a.fuName === b.origName) matched = true;
            else if (b.fuName && a.origName && b.fuName === a.origName) matched = true;
            else if (a.origName && b.origName && a.origName === b.origName) matched = true;
        }
        if (matched) {
            log(`文澜：两张赋满足条件，${player.name} 从牌堆获得赋牌`);
            // 收集两张牌的所有牌名（原牌名 + 赋牌名），去重
            const nameSet = new Set();
            [a, b].forEach(x => {
                if (x.origName) nameSet.add(x.origName);
                if (x.fuName) nameSet.add(x.fuName);
            });
            const names = Array.from(nameSet);
            names.forEach(n => {
                const idx = deckPile.findIndex(c => c.name === n);
                if (idx !== -1) {
                    const card = deckPile.splice(idx, 1)[0];
                    updateDeckCount();
                    card.isFu = true;
                    card._origName = card.name;
                    const candidates = FU_CANDIDATES.filter(x => x !== card.name);
                    card.fu = candidates.slice().sort((a, b) => aiCardValue({ name: b, type: 'trick' }) - aiCardValue({ name: a, type: 'trick' }))[0];
                    player.hand.push(card);
                    log(`${player.name} 从牌堆获得【${card.name}】并标记为赋（赋名：${card.fu}）`);
                } else {
                    log(`牌堆中没有【${n}】，无法获得`);
                }
            });
            refreshUI();
            return;
        }
        // 否则分支：选中任意张牌，有赋则换赋名，没赋则加赋名
        log(`文澜：不满足条件，${player.name} 选择任意张手牌处理`);
        const doElse = () => new Promise(res => {
            if (player.isHuman) {
                if (player.hand.length === 0) { res([]); return; }
                // 统一询问：多选任意张（取消=不处理）
                const pool = player.hand.slice();
                requestHumanMultiSelect(player, pool, pool.length, '文澜：选择任意张手牌处理（有赋则换赋名，没赋则加赋名）', true)
                    .then(sel => res(Array.isArray(sel) ? sel : []));
            } else {
                // AI：全选
                res(player.hand.slice());
            }
        });
        doElse().then(chosenCards => {
            chosenCards.forEach(c => {
                if (c.isFu) {
                    // 有赋 → 换赋名
                    const candidates = FU_CANDIDATES.filter(x => x !== c.name);
                    c.fu = candidates.slice().sort((a, b) => aiCardValue({ name: b, type: 'trick' }) - aiCardValue({ name: a, type: 'trick' }))[0];
                    log(`文澜：${c.name} 的赋名换为 ${c.fu}`);
                } else {
                    // 没赋 → 加赋名
                    markCardAsFu(player, c);
                }
            });
            refreshUI();
        });
    }


    /* ======================================================================
     *  【传说郭嘉】天妒 / 遗计
     * ==================================================================== */

    // 通用：问"是否发动"（由 player 本人决定；联机会路由到他的座位）
    function askWhether(player, title) {
        if (!player || !player.isAlive) return Promise.resolve(false);
        if (!player.isHuman) return Promise.resolve(true);
        return requestHumanChoice(title, [
            { label: '发动', value: true },
            { label: '不发动', value: false }
        ], player).then(function (v) { return v === true; });
    }

    // 闪电判定（天妒用）：黑桃/梅花 2~9 命中 → 3 点雷电伤害
    function lightningJudgeFor(player, label) {
        if (!player || !player.isAlive) return;
        log(`${player.name} 进行【闪电】的判定（${label}）`);
        const result = drawCard();
        if (!result) return;
        try { showJudgeCardFx(result); } catch (e) {}
        discardPile.push(result); recordDiscard(player, result);
        const num = parseInt(result.point, 10);
        // 闪电：只有【黑桃 2~9】命中（梅花不算）
        const hit = result.suit === '♠' && num >= 2 && num <= 9;
        log(`闪电判定：${result.suit}${result.point} ${result.name} → ${hit ? '命中，受 3 点雷电伤害' : '未命中'}`);
        if (hit) doDamage(player, 3, 'thunder');
        refreshUI();
        // 只要是判定都算 → 这次闪电判定后也能发动天妒（但不再连锁闪电）
        afterJudgeHook(player, true);
    }

    // 天妒：随机摸 1~3 张（准备阶段 / 判定后）
    function tianDuDraw(player, whenLabel) {
        if (!player || !player.isAlive || !hasSkill(player, 'tianDu')) return Promise.resolve();
        return askWhether(player, `${player.name} · 天妒（${whenLabel}）：是否随机摸 1~3 张牌？`).then(function (yes) {
            if (!yes) return;
            const n = 1 + Math.floor(io.rng() * 3);
            const got = [];
            for (let i = 0; i < n; i++) { const c = drawCard(); if (c) { player.hand.push(c); got.push(c); } }
            log(`天妒：${player.name} 随机摸了 ${got.length} 张牌`);
            refreshUI();
            // 天妒一次摸到 ≥3 张 → 可以再触发一次天妒的闪电判定（连锁）
            noteBulkGain(player, got.length, '天妒');
        });
    }

    // 判定后：拥有天妒的角色可以再发动一次（判定者不一定是传说郭嘉）
    function afterJudgeHook(player) {
        const owner = findSkillHolder('tianDu');
        if (!owner) return Promise.resolve();
        // 只要是判定都算（含天妒自己引发的闪电判定）；摸到 3 张会自然连锁下一次闪电判定
        return tianDuDraw(owner, '判定后');
    }

    // 有人一次获得 ≥3 张牌 → 拥有天妒的角色可令其进行一次【闪电】判定
    function noteBulkGain(player, count, reason) {
        if (!player || !player.isAlive || !count || count < 3) return;
        const owner = findSkillHolder('tianDu');
        if (!owner || !owner.isAlive) return;
        if (!owner.isHuman) {
            // AI 传说郭嘉：牌堆顶不是【闪电】命中牌（黑桃 2~9）时才令其进行闪电判定（判定后可天妒摸牌）
            const top = deckPile.length ? deckPile[deckPile.length - 1] : null;
            if (!top) return;
            const num = parseInt(top.point, 10);
            if (top.suit === '♠' && num >= 2 && num <= 9) return;
            lightningJudgeFor(player, '天妒');
            return;
        }
        askWhether(owner, `天妒：${player.name} 一次获得 ${count} 张牌（${reason}），是否令其进行一次【闪电】判定？`)
            .then(function (yes) {
                if (!yes) return;
                lightningJudgeFor(player, '天妒');
            });
    }


    /* ======================================================================
     *  【阴间阶梯】沙包（持恒技·死亡触发） / 质检（准备+结束阶段）
     * ==================================================================== */

    // 沙包：令此角色"死亡"一次并回到 4 体力，同时让其他人弃光手牌
    function shabaoRevive(player) {
        if (!player || !hasSkill(player, 'shabao')) return false;
        player.shabaoCount = (player.shabaoCount || 0) + 1;
        log(`沙包：${player.name} 第 ${player.shabaoCount} 次触发——其他所有角色弃置全部手牌，${player.name} 体力恢复至 4`);
        players.forEach(function (p) {
            if (p === player || !p.isAlive || !p.hand || !p.hand.length) return;
            var n = p.hand.length;
            p.hand.slice().forEach(function (c) {
                var i = p.hand.indexOf(c);
                if (i !== -1) p.hand.splice(i, 1);
                discardPile.push(c);
                recordDiscard(p, c);
                onCardLeaveHand(p, c);
            });
            log(`沙包：${p.name} 弃置了全部 ${n} 张手牌`);
        });
        player.isAlive = true;
        player.hp = 4;
        if (player.maxHp < 4) player.maxHp = 4;
        player._dyingInProgress = false;
        try { showParticles(player, 'thunder'); } catch (e) {}
        refreshUI();
        return true;
    }

    // 质检：准备阶段 / 结束阶段 —— 摸 X 张，本回合出杀次数 +X（X = 沙包触发次数）
    function zhiJianTrigger(player, whenLabel) {
        if (!player || !player.isAlive || !hasSkill(player, 'zhiJian')) return Promise.resolve();
        var x = player.shabaoCount || 0;
        if (x <= 0) {
            log(`质检：${player.name} 尚未触发过沙包，X=0（${whenLabel}）`);
            return Promise.resolve();
        }
        var got = 0;
        for (var i = 0; i < x; i++) { var c = drawCard(); if (c) { player.hand.push(c); got++; } }
        player.extraShaThisTurn = (player.extraShaThisTurn || 0) + x;
        log(`质检（${whenLabel}）：${player.name} 摸 ${got} 张牌，本回合出杀次数 +${x}（沙包已触发 ${x} 次）`);
        refreshUI();
        return Promise.resolve();
    }

    /* ======================================================================
     *  【天林梅】自問 / 格定 / 上施
     * ==================================================================== */

    // 自問：准备/结束阶段 —— 视为对牌堆使用【推心置腹】
    //   查看牌堆所有牌 → 选两张获得 → 再选两张置于牌堆顶（归还）
    //   拒绝归还 → 失去 1 点体力并获得【格定】
    //   以此法获得的牌不计入手牌上限（标记 noHandLimit）
    function ziWenTrigger(player, whenLabel) {
        if (!player || !player.isAlive || !hasSkill(player, 'ziWen')) return Promise.resolve();
        return askWhether(player, `${player.name} · 自問（${whenLabel}）：是否对牌堆使用【推心置腹】？`).then(function (yes) {
            if (!yes) return;
            const pool = deckPile.slice();
            if (pool.length < 2) { log('自問：牌堆牌不足，无法发动'); return; }
            log(`自問：${player.name} 查看牌堆 ${pool.length} 张：` + pool.slice(-12).map(c => c.suit + c.point + c.name).join('、') + (pool.length > 12 ? ' …' : ''));
            return requestHumanMultiSelect(player, pool, 2, '自問：选择两张获得', false, 2).then(function (sel) {
                const gain = (sel || []).slice(0, 2);
                if (gain.length < 2) { log('自問：没有选择两张，视为放弃'); return; }
                gain.forEach(function (c) {
                    const i = deckPile.indexOf(c);
                    if (i !== -1) deckPile.splice(i, 1);
                    c.noHandLimit = true;          // 不计入手牌上限
                    player.hand.push(c);
                });
                log(`自問：${player.name} 获得 ${gain.map(c => c.name).join('、')}（不计入手牌上限）`);
                refreshUI();
                updateDeckCount();
                // 归还：从手牌中选两张放到牌堆顶
                return requestHumanChoice('自問：归还两张牌到牌堆顶？（拒绝将失去 1 点体力并获得【格定】）', [
                    { label: '归还两张牌', value: 'return' },
                    { label: '拒绝归还（失去1体力 + 获得格定）', value: 'refuse' }
                ], player).then(function (choice) {
                    if (choice !== 'return') {
                        if (!tongTouPreventLoss(player, '失去 1 点体力')) {
                            player.hp -= 1;
                            log(`自問：${player.name} 拒绝归还，失去 1 点体力`);
                            notifyHpLost(player, 1, { type: 'skill', source: null });
                        }
                        if (!hasSkill(player, 'geDing')) {
                            player.skills.push('geDing');
                            log(`自問：${player.name} 获得了【格定】`);
                        }
                        refreshUI();
                        return;
                    }
                    const handPool = player.hand.slice();
                    if (handPool.length < 2) { log('自問：手牌不足两张，无法归还'); return; }
                    return requestHumanMultiSelect(player, handPool, 2, '自問：选择两张置于牌堆顶（归还）', false, 2).then(function (ret) {
                        const cards = (ret || []).slice(0, 2);
                        if (cards.length < 2) { log('自問：没有选择两张，视为放弃归还'); return; }
                        cards.forEach(function (c) {
                            const i = player.hand.indexOf(c);
                            if (i !== -1) player.hand.splice(i, 1);
                            deckPile.push(c);              // 牌堆顶 = 数组尾部
                        });
                        updateDeckCount();
                        log(`自問：${player.name} 将 ${cards.map(c => c.name).join('、')} 置于牌堆顶`);
                        refreshUI();
                    });
                });
            });
        });
    }

    // 格定：出牌阶段 / 结束阶段 —— 展示一张牌，本回合手牌都当它使用/打出
    function geDing() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'geDing')) return;
        if (currentPhase !== '出牌阶段' && currentPhase !== '结束阶段') { log('格定：只能在出牌/结束阶段发动'); return; }
        if (animationLock || pauseCount > 0) return;
        if (self.geDingUsedThisTurn) { log('格定：本回合已发动过'); return; }
        if (!self.hand.length) { log('格定：没有手牌可展示'); return; }
        if (!self.isHuman) { const pick = self.hand.slice().sort((a, b) => aiCardValue(b) - aiCardValue(a))[0]; if (pick) { self.geDingName = pick.name; self.geDingUsedThisTurn = true; log(`格定：${self.name} 展示【${pick.name}】，本回合手牌都可以当作【${pick.name}】使用或打出`); refreshUI(); } return; }
        requestHumanChoice('格定：展示一张牌（本回合手牌都当它使用/打出）',
            self.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c })), self)
            .then(function (card) {
                if (!card) return;
                self.geDingName = card.name;
                self.geDingUsedThisTurn = true;   // 出牌阶段限一次
                log(`格定：${self.name} 展示【${card.name}】，本回合手牌都可以当作【${card.name}】使用或打出`);
                refreshUI();
            });
    }

    // 上施：每局第一次令角色进入濒死 → 该角色回复至 1 体力，自己获得 1 护甲
    function shangShiOnDying(owner, victim) {
        if (!owner || !victim || owner.usedShangShi) return false;
        if (!hasSkill(owner, 'shangShi')) return false;
        owner.usedShangShi = true;
        victim.hp = 1;
        victim.isAlive = true;
        victim._dyingInProgress = false;
        owner.armor = (owner.armor || 0) + 1;
        log(`上施：${owner.name} 首次使 ${victim.name} 进入濒死，${victim.name} 体力回复至 1，${owner.name} 获得 1 点护甲（当前 ${owner.armor}）`);
        refreshUI();
        return true;
    }

    /* ======================================================================
     *  【令】逍遙 / 醉夢 / 酣墨
     * ==================================================================== */

    // 交换两名角色的座位（数组位置 + id 全部重排，并保持"当前玩家"指向原对象）
    function swapSeats(a, b) {
        const ia = players.indexOf(a), ib = players.indexOf(b);
        if (ia === -1 || ib === -1 || ia === ib) return false;
        const cur = players[currentPlayerIndex] || null;
        const chainedRefs = players.filter(p => chainedPlayers.has(p.id));   // 先记对象
        const tmp = players[ia]; players[ia] = players[ib]; players[ib] = tmp;
        players.forEach((p, i) => { p.id = i; });
        chainedPlayers = new Set(chainedRefs.map(p => p.id));
        if (cur) currentPlayerIndex = players.indexOf(cur);
        log(`逍遙：${a.name} 与 ${b.name} 交换了座位`);
        refreshUI();
        return true;
    }

    // 从牌堆或弃牌堆获得一张【酒】
    function gainJiuFromPiles(player, fromDiscard) {
        const pile = fromDiscard ? discardPile : deckPile;
        const name = fromDiscard ? '弃牌堆' : '牌堆';
        let idx = -1;
        for (let i = pile.length - 1; i >= 0; i--) { if (pile[i] && pile[i].name === '酒') { idx = i; break; } }
        if (idx === -1) {
            const other = fromDiscard ? deckPile : discardPile;
            const otherName = fromDiscard ? '牌堆' : '弃牌堆';
            for (let i = other.length - 1; i >= 0; i--) {
                if (other[i] && other[i].name === '酒') {
                    const c = other.splice(i, 1)[0];
                    player.hand.push(c); updateDeckCount();
                    log(`逍遙：${name}里没有【酒】，改从${otherName}获得一张`);
                    refreshUI(); return c;
                }
            }
            log(`逍遙：${name}与${otherName}都没有【酒】可拿`);
            return null;
        }
        const c = pile.splice(idx, 1)[0];
        player.hand.push(c);
        updateDeckCount();
        log(`逍遙：${player.name} 从${name}获得【酒】`);
        refreshUI();
        return c;
    }

    // 逍遙：主动技（出牌阶段限一次）
    function xiaoYao() {
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !hasSkill(self, 'xiaoYao')) return;
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        if (self.usedXiaoYaoThisTurn) { log('逍遙：本回合已发动过'); return; }
        if (!self.hand.length) { log('逍遙：没有手牌可弃置'); return; }
        const others = players.filter(p => p.isAlive && p.id !== self.id);
        if (!others.length) { log('逍遙：没有其他角色可交换座位'); return; }
        if (!self.isHuman) {
            // 优先弃装备/无懈可击；若【杀】数量大于 1，多余的杀优先于其他牌（同类中按价值最低）
            const shaCount = self.hand.filter(c => SHA_NAMES.indexOf(c.name) !== -1).length;
            let pool = self.hand.filter(c => c.type === 'equip' || c.name === '无懈可击');
            if (!pool.length && shaCount > 1) pool = self.hand.filter(c => SHA_NAMES.indexOf(c.name) !== -1);
            if (!pool.length) {
                pool = self.hand.filter(c => SHA_NAMES.indexOf(c.name) === -1);
                if (!pool.length) pool = self.hand;
            }
            const cost = pool.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b))[0];
            if (!cost) return;
            const tgt = aiBestEnemy(self, p => others.indexOf(p) >= 0) || others[0];
            const fromDiscard = discardPile.some(c => c.name === '酒');
            const doIt = () => {
                discardHandCards(self, [cost]);
                self.usedXiaoYaoThisTurn = true;
                swapSeats(self, tgt);
                self.xiaoYaoSeatChangedThisRound = true;
                self.xiaoYaoSeatChangeRound = roundCounter;
                gainJiuFromPiles(self, fromDiscard);
                log(`逍遙：${self.name} 弃置一张牌并与 ${tgt.name} 交换座位`);
                refreshUI();
            };
            if (gameMode === 'ai') {
                aiDemoBusy = true;
                (async () => {
                    try {
                        await aiDemoChoiceCard('逍遙：选择要弃置的手牌', self.hand.slice(), cost);
                        await aiDemoChoice('逍遙：选择一名角色交换座位', others.map(p => p.name), tgt.name);
                        await aiDemoChoice('逍遙：从哪一处获得一张【酒】？', ['牌堆', '弃牌堆'], fromDiscard ? '弃牌堆' : '牌堆');
                    } finally { aiDemoBusy = false; }
                    doIt();
                })();
            } else doIt();
            return;
        }
        requestHumanMultiSelect(self, self.hand.slice(), 1, '逍遙：弃置一张手牌（然后与一名其他角色交换座位）', false, 1)
            .then(sel => {
                const picked = (sel && sel[0]) ? [sel[0]] : null;
                if (!picked) { log('逍遙：取消了发动'); return; }
                discardHandCards(self, picked);
                self.usedXiaoYaoThisTurn = true;   // 出牌阶段限一次（每回合刷新）
                refreshUI();
                requestHumanChoice('逍遙：选择一名角色交换座位', others.map(p => ({ label: p.name, value: p })), self)
                    .then(target => {
                        if (!target) return;
                        swapSeats(self, target);
                        self.xiaoYaoSeatChangedThisRound = true;
                        self.xiaoYaoSeatChangeRound = roundCounter;   // 记录改座位发生在第几轮
                        requestHumanChoice('逍遙：从哪一处获得一张【酒】？', [
                            { label: '牌堆', value: 'deck' },
                            { label: '弃牌堆', value: 'discard' }
                        ], self).then(src => { gainJiuFromPiles(self, src === 'discard'); });
                    });
            });
    }

    // 逍遙（第二条）：别人回合结束时，若本轮没改过座位 → 弃两张不同颜色的牌，执行一个额外回合
    function xiaoYaoExtraTurnHook(endingPlayer) {
        const owner = findSkillHolder('xiaoYao');
        if (!owner || !owner.isAlive || !hasSkill(owner, 'xiaoYao')) return Promise.resolve();
        if (endingPlayer && endingPlayer.id === owner.id) return Promise.resolve();
        if (owner._xiaoYaoExtraRound === roundCounter) return Promise.resolve();
        // 规则：**上轮**没有更改座次才能发动（用轮次号判断，跨轮也记得住）
        const changeRound = owner.xiaoYaoSeatChangeRound;
        if (typeof changeRound === 'number' && changeRound === roundCounter - 1) {
            log('逍遙：上轮更改过座次，本轮不能弃牌换额外回合');
            return Promise.resolve();
        }
        const reds = owner.hand.filter(cardIsRed);
        const blacks = owner.hand.filter(cardIsBlack);
        if (!reds.length || !blacks.length) return Promise.resolve();
        const ask = () => {
            if (!owner.isHuman) {
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    return aiDemoChoice('逍遙：是否弃置两张不同颜色的牌，执行一个额外回合？', ['发动', '不发动'], '发动')
                        .then(() => { aiDemoBusy = false; return true; });
                }
                return Promise.resolve(true);
            }
            return askWhether(owner, '逍遙：是否弃置两张不同颜色的牌，执行一个额外回合？');
        };
        return ask().then(yes => {
            if (!yes) return;
            owner._xiaoYaoExtraRound = roundCounter;
            // 用与狸逝冥·推碑相同的选牌方式（先选红、再选黑）
            return pickDiscardForEffect(owner, '逍遙：选择一张红色（♥/♦）的牌弃置', cardIsRed).then(redCard => {
                if (redCard) doDiscardCard(owner, redCard);
                return pickDiscardForEffect(owner, '逍遙：选择一张黑色（♠/♣）的牌弃置', cardIsBlack).then(blackCard => {
                    if (blackCard) doDiscardCard(owner, blackCard);
                    log(`逍遙：${owner.name} 弃置两张不同颜色的牌，本回合结束后执行一个额外回合`);
                    pendingExtraTurnPlayer = owner.id;   // 交给 nextTurn 正确插入，避免"刚开始就被结束"
                    refreshUI();
                });
            });
        });
    }

    // 额外回合（不带 回天 的代价）
    function startExtraTurnFor(player, resumeIdx) {
        extraTurnActive = true;
        resumeAfterExtra = resumeIdx;
        resumeAfterExtraPlayer = players[resumeIdx] || null;
        currentPlayerIndex = player.id;
        currentPhase = '准备阶段';
        fengQiPrepareFired = false; jinCuiPrepareFired = false; p409PrepareFired = false;
        xianShenPrepareFired = false; longTengPrepareFired = false; fengTianPrepareFired = false; tuiBeiFired = false;
        players.forEach(pp => { pp._tianDuPrepDone = false; });
        selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; discardSelectedCards = [];
        shaUsedThisTurn = false; wineUsedThisTurn = false; xinghunUsedThisTurn = false;
        refreshUI();
        // 逐阶段推进（照 回天 的做法）：准备 → 判定 → 摸牌 → 出牌
        gameSetTimeout(() => {
            currentPhase = '判定阶段'; refreshUI();
            gameSetTimeout(() => {
                currentPhase = '摸牌阶段';
                const c1 = drawCard(); const c2 = drawCard();
                if (c1) player.hand.push(c1);
                if (c2) player.hand.push(c2);
                log(`逍遙：${player.name} 额外回合摸两张牌`);
                refreshUI();
                gameSetTimeout(() => {
                    currentPhase = '出牌阶段'; refreshUI();
                    log(`逍遙：${player.name} 的额外回合进入出牌阶段`);
                    try { zuiMengOnPlayPhaseStart(player); } catch (e) { console.error('[zuiMeng@xiaoYao]', e); }
                    if (!player.isHuman) gameSetTimeout(() => aiPlayPhase(player), 800);
                }, 400);
            }, 400);
        }, 400);
    }

    // 醉夢：其他角色的出牌阶段开始时，令双方各视为使用一张【酒】
    function zuiMengOnPlayPhaseStart(actor) {
        const owner = findSkillHolder('zuiMeng');
        if (!owner || !owner.isAlive || !hasSkill(owner, 'zuiMeng')) return Promise.resolve();
        if (!actor || actor.id === owner.id) return Promise.resolve();
        if (owner._zuiMengRound === roundCounter) return Promise.resolve();
        const askZuiMeng = () => {
            if (!owner.isHuman) {
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    return aiDemoChoice(`醉夢：是否令 ${actor.name} 与你各视为使用一张【酒】？`, ['发动', '不发动'], '发动')
                        .then(() => { aiDemoBusy = false; return true; });
                }
                return Promise.resolve(true);   // AI 醉夢 100% 发动
            }
            return askWhether(owner, `醉夢：是否令 ${actor.name} 与你各视为使用一张【酒】？`);
        };
        return askZuiMeng().then(yes => {
            if (!yes) return;
            owner._zuiMengRound = roundCounter;
            owner.wineBuff = true;
            actor.wineBuff = true;
            owner._zuiMengTarget = actor.id;
            actor._zuiMengFrom = owner.id;
            actor._zuiMengActive = true;          // 注意：不能用 _zuiMengFrom 的真假判断（座位 0 是 falsy）
            log(`醉夢：${owner.name} 与 ${actor.name} 各视为使用一张【酒】`);
            refreshUI();
            // 【酣墨】虚拟【酒】也算"使用酒" → 各自有酣墨的都触发
            [owner, actor].forEach(function (u) {
                if (u && u.isAlive && hasSkill(u, 'hanMo')) {
                    try { hanMoTrigger(u); } catch (e) { console.error('[hanMo@zuiMeng]', e); }
                }
            });
        });
    }

    // 醉夢：目标本回合使用/打出牌时 → 令二选一
    // 令 AI：回合外选择普通锦囊的优先级：有敌人手牌少于 3 张时优先【万箭齐发】；否则优先【顺手牵羊】
    function aiLingPickTrick(owner, trickList) {
        if (!trickList || !trickList.length) return null;
        const lowHandEnemy = players.some(p => p.isAlive && aiIsEnemy(owner, p) && p.hand.length < 3);
        if (lowHandEnemy && trickList.indexOf('万箭齐发') !== -1) return '万箭齐发';
        if (trickList.indexOf('顺手牵羊') !== -1) return '顺手牵羊';
        return trickList[0];
    }

    function zuiMengOnTargetCardUsed(actor) {
        const owner = findSkillHolder('zuiMeng');
        if (!owner || !owner.isAlive || !actor || !actor._zuiMengActive) return Promise.resolve();
        if (actor._zuiMengFrom !== owner.id) return Promise.resolve();
        if (owner._zuiMengBusy) return Promise.resolve();
        owner._zuiMengBusy = true;
        const finish = function () { owner._zuiMengBusy = false; refreshUI(); };
        if (!owner.isHuman) {
            // AI：优先用对方本回合用过的普通锦囊（含自己酣墨视为使用过的锦囊）；没有就用其手牌里一张可用的（选价值最高的）
            const AI_TRICKS = ['无中生有', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义', '决斗', '顺手牵羊', '过河拆桥', '火攻', '借刀杀人'];
            const usedTricks = (actor._usedTrickNames || []).filter(n2 => AI_TRICKS.indexOf(n2) !== -1);
            const ownHanMo = (owner._hanMoUsedTricksThisTurn || []).filter(n2 => AI_TRICKS.indexOf(n2) !== -1);
            const allTricks = AI_TRICKS.filter(n2 => usedTricks.indexOf(n2) !== -1 || ownHanMo.indexOf(n2) !== -1);
            const opt1FailedThisTurn = owner._zuiMengOpt1FailedTurn === turnCounter;
            const nm0 = aiLingPickTrick(owner, allTricks);
            const SPECIAL_USABLE = ['乐不思蜀', '兵粮寸断', '闪电', '铁索连环'];
            let pick = null;
            if (!opt1FailedThisTurn) {
                (actor.hand || []).forEach(card => {
                    if (card.type === 'equip') return;
                    if (!(canUseNameNow(owner, card.name) || SPECIAL_USABLE.indexOf(card.name) !== -1)) return;
                    if (!pick || aiCardValue(card) > aiCardValue(pick)) pick = card;
                });
            }
            const RUN = async () => {
                try {
                    if (gameMode === 'ai') {
                        aiDemoBusy = true;
                        const optLabel = nm0 ? '2. 使用其本回合用过的一张普通锦囊' : (pick ? '1. 观看其手牌并使用其中一张' : '不发动');
                        await aiDemoChoice(`醉夢：${actor.name} 使用了牌，是否发动？`,
                            ['1. 观看其手牌并使用其中一张', '2. 使用其本回合用过的一张普通锦囊', '不发动'], optLabel);
                        if (nm0) await aiDemoChoice('醉夢：选择要使用的锦囊', allTricks, nm0);
                        else if (pick) await aiDemoChoiceCard('醉夢：选择其一张手牌使用', (actor.hand || []).slice(), pick);
                    }
                } finally { if (gameMode === 'ai') aiDemoBusy = false; }
                if (nm0) {
                    log(`醉夢：${owner.name} 视为使用【${nm0}】`);
                    useCardAsPlayer(owner, { name: nm0, suit: '', point: '', type: 'trick', virtual: true }).then(finish);
                    return;
                }
                if (!pick) {
                    if (!opt1FailedThisTurn) {
                        owner._zuiMengOpt1FailedTurn = turnCounter;
                        log('醉夢：对方没有可使用的牌（本回合不再尝试选项一）');
                    } else {
                        log('醉夢：本回合已放弃选项一');
                    }
                    finish(); return;
                }
                const ix = actor.hand.indexOf(pick);
                if (ix !== -1) actor.hand.splice(ix, 1);
                owner.hand.push(pick);
                log(`醉夢：${owner.name} 使用 ${actor.name} 那张【${pick.name}】`);
                useCardAsPlayer(owner, pick).then(finish);
            };
            RUN();
            return;
        }
        return requestHumanChoice(`醉夢：${actor.name} 使用了牌，是否发动？`, [
            { label: '1. 观看其手牌并使用其中一张（不可用则跳过）', value: 1 },
            { label: '2. 使用其本回合用过的一张普通锦囊', value: 2 },
            { label: '不发动', value: 0 }
        ], owner).then(choice => {
            if (!choice) { finish(); return; }
            if (choice === 1) {
                const hand = (actor.hand || []).slice();
                if (!hand.length) { owner._zuiMengOpt1FailedTurn = turnCounter; log('醉夢：对方没有手牌'); finish(); return; }
                return requestHumanChoice('醉夢：选择其一张手牌使用（不可使用的会跳过）',
                    hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c })), owner)
                    .then(card => {
                        if (!card) { finish(); return; }
                        const idx = actor.hand.indexOf(card);
                        if (idx !== -1) actor.hand.splice(idx, 1);
                        const SPECIAL_USABLE = ['乐不思蜀', '兵粮寸断', '闪电', '铁索连环'];
                        const usable = card.type !== 'equip' &&
                            (canUseNameNow(owner, card.name) || SPECIAL_USABLE.indexOf(card.name) !== -1);
                        if (!usable) {
                            owner._zuiMengOpt1FailedTurn = turnCounter;
                            log(`醉夢：${card.name} 现在无法使用，跳过（牌放回）`);
                            actor.hand.push(card);
                            finish(); return;
                        }
                        owner.hand.push(card);
                        log(`醉夢：${owner.name} 使用 ${actor.name} 那张【${card.name}】`);
                        useCardAsPlayer(owner, card).then(finish);
                    });
            }
            const tricks = [];
            (actor._usedTrickNames || []).forEach(n2 => { if (tricks.indexOf(n2) === -1) tricks.push(n2); });
            (owner._hanMoUsedTricksThisTurn || []).forEach(n2 => { if (tricks.indexOf(n2) === -1) tricks.push(n2); });
            if (!tricks.length) { log('醉夢：对方本回合没有使用过普通锦囊'); finish(); return; }
            return requestHumanChoice('醉夢：选择要使用的锦囊', tricks.map(n2 => ({ label: n2, value: n2 })), owner)
                .then(nm => {
                    if (!nm) { finish(); return; }
                    log(`醉夢：${owner.name} 视为使用【${nm}】`);
                    useCardAsPlayer(owner, { name: nm, suit: '', point: '', type: 'trick', virtual: true }).then(finish);
                });
        });
    }

    // ======================= 郭策 =======================
    function pingDingCountOf(p) { return (p && p.pingDingMarks) ? p.pingDingMarks : 0; }

    function guoCeOwners() { return players.filter(p => p && p.isAlive && hasSkill(p, 'fuHai')); }

    function addPingDingMark(target, n) {
        if (!target || !target.isAlive) return;
        n = n || 1;
        target.pingDingMarks = (target.pingDingMarks || 0) + n;
        log(`平定：${target.name} 获得 ${n} 个「平定」标记（共 ${target.pingDingMarks} 个）`);
        refreshUI();
    }

    // 平定：有「平定」标记的角色每回合前 X 张牌不能指定郭策为目标（X 为其拥有的标记数）
    function pingDingBlocksTarget(user, target) {
        if (!user || !target || !target.isAlive) return false;
        if (user.id === target.id) return false;
        if (!hasSkill(target, 'fuHai')) return false;
        const x = pingDingCountOf(user);
        if (x <= 0) return false;
        return (user.pingDingUsedCards || 0) < x;
    }

    // 覆海：有「平定」标记的角色不能响应郭策对其使用的牌
    function fuHaiBlocksResponse(responder, user) {
        if (!responder || !user) return false;
        if (responder.id === user.id) return false;
        if (!hasSkill(user, 'fuHai')) return false;
        return pingDingCountOf(responder) > 0;
    }

    // 涛进：重铸后的接下来 X 张牌不能被响应
    function taoJinBlocksResponse(responder, user) {
        if (!responder || !user) return false;
        if (responder.id === user.id) return false;
        if (!hasSkill(user, 'taoJin')) return false;
        return !!user.taoJinShield;
    }

    // 覆海：郭策使用牌指定有「平定」标记的角色为目标时，若本回合以此法获得的牌少于 3 张，摸一张
    function fuHaiTryDraw(user, target) {
        if (!user || !user.isAlive || !hasSkill(user, 'fuHai')) return;
        if (!target || !target.isAlive || pingDingCountOf(target) <= 0) return;
        const drawn = user.fuHaiDrawnThisTurn || 0;
        if (drawn >= 3) { log('覆海：本回合以此法已获得 3 张牌，不再摸牌'); return; }
        user.fuHaiDrawnThisTurn = drawn + 1;
        const c = drawCard();
        if (c) user.hand.push(c);
        log(`覆海：${user.name} 指定有「平定」标记的 ${target.name} 为目标，摸一张牌（本回合 ${user.fuHaiDrawnThisTurn}/3）`);
        refreshUI();
    }

    // 英霸（出牌阶段限一次）
    function yingBa() {
        if (currentPhase !== '出牌阶段') { log('英霸：只能在出牌阶段发动'); return; }
        if (animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman || !hasSkill(self, 'yingBa')) return;
        if (self.usedYingBaThisTurn) { log('英霸：本回合已发动过'); return; }
        const others = players.filter(p => p && p.isAlive && p.id !== self.id && p.maxHp > 1);
        if (others.length === 0) { log('英霸：没有体力上限大于1的其他角色'); return; }
        pickTargetFor(self, others, '英霸：选择一名体力上限大于1的其他角色（令其失去1点体力、减1点体力上限并获得1个「平定」标记）').then(t => {
            if (!t) return;
            self.usedYingBaThisTurn = true;
            log(`${self.name} 发动【英霸】，选择 ${t.name}`);
            if (!tongTouPreventLoss(t, '失去 1 点体力')) t.hp -= 1;
            t.maxHp = Math.max(1, t.maxHp - 1);
            addPingDingMark(t, 1);
            self.maxHp = Math.max(1, self.maxHp - 1);
            log(`${self.name} 减少1点体力上限（当前 ${self.maxHp}）`);
            refreshUI();
            if (t.hp <= 0) startDyingCheck(t);
        });
    }

    // 冯河：选择一项（将1张牌交给一名其他角色 / 重铸1张牌，重铸常驻且可重铸任意手牌）
    function fengHeChoice(player) {
        const aliveOthers = players.filter(p => p && p.isAlive && p.id !== player.id);
        const doGive = (card, to) => {
            const i = player.hand.indexOf(card);
            if (i === -1) return;
            player.hand.splice(i, 1);
            to.hand.push(card);
            log(`冯河：${player.name} 将【${card.name}】交给 ${to.name}`);
            refreshUI();
        };
        const pickGive = () => new Promise(res => {
            requestHumanChoice('冯河：选择1张牌交给一名其他角色', player.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(card => {
                if (!card) { res(false); return; }
                requestHumanChoice('冯河：选择一名其他角色', aliveOthers.map(p => ({ label: p.name, value: p }))).then(to => {
                    if (to) doGive(card, to);
                    res(!!to);
                });
            });
        });
        const pickRecast = () => new Promise(res => {
            if (player.hand.length === 0) { res(false); return; }
            requestHumanChoice('冯河：选择1张牌重铸', player.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}`, value: c }))).then(card => {
                if (card) { recastCard(player, card, true); res(true); }
                else res(false);
            });
        });
        if (player.isHuman) {
            if (player.hand.length === 0) return;
            const opts = [];
            if (aliveOthers.length > 0) opts.push({ label: '将1张牌交给一名其他角色', value: 'give' });
            opts.push({ label: '重铸1张牌', value: 'recast' });
            const ask = () => requestHumanChoice('冯河：选择一项', opts).then(v => {
                if (v === 'recast') pickRecast().then(ok => { if (!ok) ask(); });
                else if (v === 'give') pickGive().then(ok => { if (!ok && aliveOthers.length > 0) ask(); });
                else ask();
            });
            ask();
            return;
        }
        // AI：优先重铸一张手牌（重铸选项常驻，任意手牌都可重铸）
        if (player.hand.length > 0) recastCard(player, player.hand[player.hand.length - 1], true);
    }

    // 慧识（出牌阶段限一次）
    function huiShi() {
        if (currentPhase !== '出牌阶段') { log('慧识：只能在出牌阶段发动'); return; }
        if (animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman || !hasSkill(self, 'huiShi')) return;
        if (self.usedHuiShiThisTurn) { log('慧识：本回合已发动过'); return; }
        if (self.maxHp >= 10) { log('慧识：体力上限已达到10，无需发动'); return; }
        self.usedHuiShiThisTurn = true;
        const n = Math.min(5, deckPile.length);
        const top = deckPile.slice(deckPile.length - n);
        log(`慧识：${self.name} 展示牌堆顶 ${n} 张牌：${top.map(c => `${c.suit}${c.point}${c.name}`).join('、') || '无'}`);
        top.forEach(c => showCardExplodeFx(c, self));
        const suitCount = new Set(top.map(c => c.suit)).size;
        const add = Math.min(suitCount, Math.max(0, 10 - self.maxHp));
        self.maxHp += add;
        log(`慧识：共有 ${suitCount} 种花色，${self.name} 体力上限 +${add}（当前 ${self.maxHp}）`);
        refreshUI();
        const alive = players.filter(p => p && p.isAlive);
        const opts = alive.map(p => ({ label: p.name + (p.id === self.id ? '（自己）' : ''), value: p }));
        opts.push({ label: '不交出', value: null });
        requestHumanChoice('慧识：是否将这 ' + n + ' 张牌交给一名角色？（若该角色手牌数为全场最多，你减1点体力上限）', opts).then(target => {
            if (!target) { log('慧识：不交出这些牌'); refreshUI(); return; }
            const m = Math.min(n, deckPile.length);
            const removed = [];
            for (let i = 0; i < m; i++) { const c = deckPile.pop(); if (c) removed.push(c); }
            removed.forEach(c => target.hand.push(c));
            updateDeckCount();
            log(`慧识：${self.name} 将展示的 ${removed.length} 张牌交给 ${target.name}`);
            const maxHand = Math.max(...players.filter(p => p.isAlive).map(p => p.hand.length));
            if (target.hand.length >= maxHand) {
                self.maxHp = Math.max(1, self.maxHp - 1);
                log(`慧识：${target.name} 的手牌数为全场最多，${self.name} 体力上限 -1（当前 ${self.maxHp}）`);
            }
            refreshUI();
        });
    }

    // 天翊（觉醒技）
    function tianYiConditionMet() {
        const alive = players.filter(p => p && p.isAlive);
        return alive.length > 0 && alive.every(p => (p.damageTakenCount || 0) > 0);
    }

    function tianYiAwaken(cur) {
        if (!cur || cur.tianYiAwakened) return Promise.resolve();
        cur.tianYiAwakened = true;
        cur.tianYiReady = false;
        cur.maxHp = (cur.maxHp || 1) + 2;
        cur.hp = Math.min(cur.maxHp, (cur.hp || 0) + 1);
        log(`天翊（觉醒技）：${cur.name} 增加2点体力上限并回复1点体力（当前 ${cur.hp}/${cur.maxHp}）`);
        refreshUI();
        return new Promise(res => {
            const alive = players.filter(p => p && p.isAlive);
            if (cur.isHuman) {
                requestHumanChoice('天翊：选择一名角色令其获得「佐幸」', alive.map(p => ({ label: p.name + (p.id === cur.id ? '（自己）' : ''), value: p }))).then(v => {
                    grantZuoXing(v || cur, cur);
                    res();
                });
            } else {
                const same = alive.filter(p => p.identity === cur.identity);
                const target = same.length > 0 ? same[0] : (alive[0] || cur);
                grantZuoXing(target, cur);
                res();
            }
        });
    }

    function grantZuoXing(target, granter) {
        if (!target) return;
        if (!target.skills) target.skills = [];
        if (target.skills.indexOf('zuoXing') === -1) target.skills.push('zuoXing');
        target.zuoXingGranterId = granter ? granter.id : null;
        log(`天翊：${target.name} 获得【佐幸】（给予者：${granter ? granter.name : '无'}）`);
        refreshUI();
    }

    const ZUOXING_TRICKS = ['无中生有', '南蛮入侵', '万箭齐发', '桃园结义', '五谷丰登', '决斗', '火攻', '过河拆桥', '顺手牵羊', '借刀杀人', '铁索连环'];

    function zuoXingUsableNames(player) {
        const used = player.zuoXingUsedNamesThisTurn || [];
        return ZUOXING_TRICKS.filter(nm => used.indexOf(nm) === -1);
    }

    function zuoXingGranterOf(player) {
        if (!player) return null;
        return players.find(p => p && p.id === player.zuoXingGranterId) || null;
    }

    // 佐幸（出牌阶段，由获得此技能的角色拥有）
    function zuoXing() {
        if (currentPhase !== '出牌阶段') { log('佐幸：只能在出牌阶段发动'); return; }
        if (animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman || !hasSkill(self, 'zuoXing')) return;
        const granter = zuoXingGranterOf(self);
        if (!granter || !granter.isAlive || granter.maxHp <= 1) { log('佐幸：给予者不在场或体力上限不大于1，无法发动'); return; }
        const avail = zuoXingUsableNames(self);
        if (avail.length === 0) { log('佐幸：本回合所有普通锦囊都已以此法使用过'); return; }
        requestHumanChoice('佐幸：选择视为使用的普通锦囊（本回合未以此法使用过）', avail.map(nm => ({ label: nm, value: nm }))).then(nm => {
            if (!nm) return;
            granter.maxHp = Math.max(1, granter.maxHp - 1);
            if (!self.zuoXingUsedNamesThisTurn) self.zuoXingUsedNamesThisTurn = [];
            self.zuoXingUsedNamesThisTurn.push(nm);
            log(`佐幸：${self.name} 令 ${granter.name} 减少1点体力上限（当前 ${granter.maxHp}），视为使用【${nm}】`);
            refreshUI();
            useVirtualTrick(self, nm, '佐幸');
        });
    }

    // 辉逝（限定技）
    function huiShi2() {
        if (currentPhase !== '出牌阶段') { log('辉逝：只能在出牌阶段发动'); return; }
        if (animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self || !self.isAlive || !self.isHuman || !hasSkill(self, 'huiShi2')) return;
        if (self.usedHuiShi2) { log('辉逝：本局已发动过'); return; }
        if (self.maxHp <= 2) { log('辉逝：需要体力上限大于2'); return; }
        const alive = players.filter(p => p && p.isAlive);
        requestHumanChoice('辉逝：选择一名角色（其摸四张牌，未触发的觉醒技视为满足觉醒条件）', alive.map(p => ({ label: p.name + (p.id === self.id ? '（自己）' : ''), value: p }))).then(target => {
            if (!target) return;
            self.usedHuiShi2 = true;
            self.maxHp = Math.max(1, self.maxHp - 2);
            log(`辉逝（限定技）：${self.name} 减少2点体力上限（当前 ${self.maxHp}）`);
            for (let i = 0; i < 4; i++) { const c = drawCard(); if (c) target.hand.push(c); }
            log(`辉逝：${target.name} 摸四张牌`);
            refreshUI();
            if (hasSkill(target, 'tianYi') && !target.tianYiAwakened && target.isAlive) {
                target.tianYiReady = true;
                log(`辉逝：${target.name} 的觉醒技【天翊】视为满足觉醒条件（将在其下次准备阶段觉醒）`);
            }
        });
    }

    // 郭策 AI：自动发动英霸 / 慧识 / 辉逝
    function aiGuoCePlay(player) {
        if (!player || !player.isAlive || currentPhase !== '出牌阶段') return false;
        if (hasSkill(player, 'yingBa') && !player.usedYingBaThisTurn) {
            const cands = players.filter(p => p && p.isAlive && p.id !== player.id && p.maxHp > 1);
            if (cands.length > 0) {
                const enemies = cands.filter(p => p.identity !== player.identity);
                const t = (enemies.length ? enemies : cands)[0];
                const doYingBa = () => {
                    player.usedYingBaThisTurn = true;
                    log(`${player.name} 发动【英霸】，选择 ${t.name}`);
                    if (!tongTouPreventLoss(t, '失去 1 点体力')) t.hp -= 1;
                    t.maxHp = Math.max(1, t.maxHp - 1);
                    addPingDingMark(t, 1);
                    player.maxHp = Math.max(1, player.maxHp - 1);
                    log(`${player.name} 减少1点体力上限（当前 ${player.maxHp}）`);
                    refreshUI();
                    if (t.hp <= 0) startDyingCheck(t);
                };
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoice('英霸：选择一名体力上限大于1的其他角色', cands.map(p => p.name), t.name)
                        .catch(() => {}).then(() => {
                            aiDemoBusy = false;
                            if (player.isAlive && currentPhase === '出牌阶段' && !player.usedYingBaThisTurn) doYingBa();
                        });
                    return true;
                }
                doYingBa();
                return true;
            }
        }
        if (hasSkill(player, 'huiShi') && !player.usedHuiShiThisTurn && player.maxHp < 10) {
            const n = Math.min(5, deckPile.length);
            const top = deckPile.slice(deckPile.length - n);
            const suitCount = new Set(top.map(c => c.suit)).size;
            const add = Math.min(suitCount, Math.max(0, 10 - player.maxHp));
            const doHuiShi = () => {
                player.usedHuiShiThisTurn = true;
                player.maxHp += add;
                log(`慧识：${player.name} 展示牌堆顶 ${n} 张牌（${top.map(c => `${c.suit}${c.point}${c.name}`).join('、') || '无'}），体力上限 +${add}（当前 ${player.maxHp}）`);
                refreshUI();
            };
            if (gameMode === 'ai') {
                aiDemoBusy = true;
                aiDemoChoice(`慧识：展示牌堆顶 ${n} 张牌（体力上限 +${add}）`, top.map(c => `${c.suit}${c.point} ${c.name}`), '')
                    .catch(() => {}).then(() => {
                        aiDemoBusy = false;
                        if (player.isAlive && currentPhase === '出牌阶段' && !player.usedHuiShiThisTurn) doHuiShi();
                    });
                return true;
            }
            doHuiShi();
            return true;
        }
        if (hasSkill(player, 'huiShi2') && !player.usedHuiShi2 && player.maxHp > 2) {
            const doHuiShi2 = () => {
                player.usedHuiShi2 = true;
                player.maxHp = Math.max(1, player.maxHp - 2);
                log(`辉逝（限定技）：${player.name} 减少2点体力上限（当前 ${player.maxHp}），选择自己`);
                for (let i = 0; i < 4; i++) { const c = drawCard(); if (c) player.hand.push(c); }
                log(`辉逝：${player.name} 摸四张牌`);
                refreshUI();
                if (hasSkill(player, 'tianYi') && !player.tianYiAwakened && player.isAlive) {
                    player.tianYiReady = true;
                    log(`辉逝：${player.name} 的觉醒技【天翊】视为满足觉醒条件（将在其下次准备阶段觉醒）`);
                }
            };
            if (gameMode === 'ai') {
                aiDemoBusy = true;
                aiDemoChoice('辉逝：选择一名角色（令其摸四张牌并视为满足觉醒条件）', players.filter(p => p && p.isAlive).map(p => p.name), player.name)
                    .catch(() => {}).then(() => {
                        aiDemoBusy = false;
                        if (player.isAlive && currentPhase === '出牌阶段' && !player.usedHuiShi2) doHuiShi2();
                    });
                return true;
            }
            doHuiShi2();
            return true;
        }
        if (hasSkill(player, 'zuoXing')) {
            const g = zuoXingGranterOf(player);
            const names = zuoXingUsableNames(player);
            if (g && g.isAlive && g.maxHp > 1 && names.length > 0) {
                const nm = names.indexOf('无中生有') !== -1 ? '无中生有' : names[0];
                const doZuoXing = () => {
                    g.maxHp = Math.max(1, g.maxHp - 1);
                    if (!player.zuoXingUsedNamesThisTurn) player.zuoXingUsedNamesThisTurn = [];
                    player.zuoXingUsedNamesThisTurn.push(nm);
                    log(`佐幸：${player.name} 令 ${g.name} 减少1点体力上限（当前 ${g.maxHp}），视为使用【${nm}】`);
                    refreshUI();
                    useVirtualTrick(player, nm, '佐幸');
                };
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoice('佐幸：选择一张本回合未以此法使用过的普通锦囊牌', names, nm)
                        .catch(() => {}).then(() => {
                            aiDemoBusy = false;
                            if (player.isAlive && currentPhase === '出牌阶段') doZuoXing();
                        });
                    return true;
                }
                doZuoXing();
                return true;
            }
        }
        return false;
    }

    // 【重铸】铁索连环：弃置这张牌 → 摸一张牌（allowAny 时允许重铸任意手牌，供冯河使用）
    function isRecastable(player, card) {
        if (!player || !card) return false;
        if (card.name === '铁索连环') return true;
        // 鸾锁：被锁定、视为【铁索连环】的牌也能重铸
        try { return !!isCardVirtualIronChain(player, card); } catch (e) { return false; }
    }

    function recastCard(player, card, allowAny) {
        if (!player || !card) return false;
        if (!allowAny && !isRecastable(player, card)) return false;
        const isIronRecast = card.name === '铁索连环' || isCardVirtualIronChain(player, card);
        const i = player.hand.indexOf(card);
        if (i === -1) return false;
        player.hand.splice(i, 1);
        discardPile.push(card);
        recordDiscard(player, card);
        onCardLeaveHand(player, card);
        onMagneticCardLeaveHand(player, card);   // 重铸也是弃置：磁牌离开手牌区触发狂磁
        const c = drawCard();
        if (c) player.hand.push(c);
        log(`${player.name} 重铸【${card.name}】：弃置并获得一张牌`);
        if (isIronRecast) luanFengDrawForIronChain(player);
        selectedHandCard = null; selectedEffectiveName = null; selectedTargetPlayer = null; selectedIronChainTargets = [];
        refreshUI();
        return true;
    }

    // 让某个角色"使用一张牌"——不动 currentPlayerIndex / 阶段，按牌名直接结算
    // （旧实现临时改 currentPlayerIndex 会让回合流程错乱：跳到别人回合并卡死）
    function useCardAsPlayer(user, card) {
        return new Promise(resolve => {
            const done = () => { try { refreshUI(); } catch (e) {} resolve(); };
            if (!user || !user.isAlive || !card) { done(); return; }
            const nm = card.name || '';
            // 真实牌（比如从别人手里拿来的）用完进弃牌堆；虚拟牌本来就不在手上
            if (!card.virtual) {
                const hi = user.hand.indexOf(card);
                if (hi !== -1) user.hand.splice(hi, 1);
                discardPile.push(card);
                try { recordDiscard(user, card); } catch (e) {}
                try { onCardLeaveHand(user, card); } catch (e) {}
            }
            const TRICKS = ['无中生有', '过河拆桥', '顺手牵羊', '决斗', '火攻', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义', '借刀杀人'];
            if (TRICKS.indexOf(nm) !== -1) {
                useVirtualTrick(user, nm, '酣墨/醉夢').then(done).catch(done);
                return;
            }
            if (nm === '酒') {
                user.wineBuff = true; wineUsedThisTurn = true;
                log(`${user.name} 视为使用【酒】（下一张杀伤害+1）`);
                if (hasSkill(user, 'hanMo')) { try { hanMoTrigger(user); } catch (e) {} }
                done(); return;
            }
            if (nm === '桃') {
                if (user.hp < user.maxHp) { user.hp = Math.min(user.maxHp, user.hp + 1); log(`${user.name} 视为使用【桃】，回复 1 点体力`); }
                else { log(`${user.name} 体力已满，桃无效果`); }
                done(); return;
            }
            // 延时锦囊：放进目标的判定区（闪电放自己）
            const DELAYED = ['乐不思蜀', '兵粮寸断', '闪电'];
            if (DELAYED.indexOf(nm) !== -1) {
                const cands = (nm === '闪电')
                    ? [user]
                    : players.filter(p => p.isAlive && p.id !== user.id && !judgeHasCard(p, nm));
                if (!cands.length) { log(`${user.name} 没有可使用【${nm}】的目标，跳过`); done(); return; }
                pickTargetFor(user, cands, `视为使用【${nm}】：选择目标`).then(t => {
                    if (!t) { done(); return; }
                    log(`${user.name} 视为对 ${t.name} 使用【${nm}】`);
                    onCardUsed(user, t.id === user.id, card, [t.id]);
                    const _placeJudgeCard = () => { keepFuForJudge(card); t.judgeArea.push(card); refreshUI(); done(); };
                    if (nm !== '闪电' && t && t.id !== user.id && t.isAlive && hasSkill(t, 'fanTian')) {
                        fanTianTry(user, t).then(win => {
                            if (win) { fanTianDeferredDrop(user); log(`反天：${t.name} 取消了【${nm}】的目标`); refreshUI(); done(); return; }
                            fanTianDeferredFlush(user);
                            _placeJudgeCard();
                        });
                    } else {
                        fanTianDeferredFlush(user);
                        _placeJudgeCard();
                    }
                }).catch(done);
                return;
            }
            // 铁索连环：选 1~2 个目标后横置/解除
            if (nm === '铁索连环') {
                const cands = players.filter(p => p.isAlive);
                if (!cands.length) { done(); return; }
                pickTargetFor(user, cands, '视为使用【铁索连环】：选择第 1 个目标').then(t1 => {
                    const finishChain = (list) => {
                        if (!list.length) { done(); return; }
                        log(`${user.name} 视为使用【铁索连环】（目标：${list.map(p => p.name).join('、')}）`);
                        onCardUsed(user, list.indexOf(user) !== -1, card, list.map(p => p.id));
                        useIronChain(user, list);
                        luanFengDrawForIronChain(user);
                        refreshUI();
                        done();
                    };
                    if (!t1) { done(); return; }
                    const rest = cands.filter(p => p.id !== t1.id && !chainedPlayers.has(p.id));
                    const applySecond = (t2) => finishChain(t2 ? [t1, t2] : [t1]);
                    if (!rest.length) { finishChain([t1]); return; }
                    requestHumanChoice('铁索连环：是否再选一名目标？', [
                        { label: '再选一名', value: true },
                        { label: '就这样', value: false }
                    ], user).then(v => {
                        if (!v) { finishChain([t1]); return; }
                        requestHumanChoice('铁索连环：选择第 2 个目标', rest.map(p => ({ label: p.name, value: p })), user)
                            .then(t2 => applySecond(t2));
                    });
                }).catch(done);
                return;
            }
            if (SHA_NAMES.indexOf(nm) !== -1) {
                const cands = players.filter(p => p.isAlive && p.id !== user.id);
                if (!cands.length) { done(); return; }
                pickTargetFor(user, cands, `视为使用【${nm}】：选择目标`).then(t => {
                    if (!t) { done(); return; }
                    log(`${user.name} 视为使用【${nm}】→ ${t.name}`);
                    onCardUsed(user, false, card, [t.id]);
                    Promise.resolve(resolveSha(user, t, card, false, nm === '火杀')).then(done).catch(done);
                }).catch(done);
                return;
            }
            log(`${user.name} 无法使用【${nm}】，跳过`);
            done();
        });
    }

    // 酣墨：使用【酒】（含虚拟酒）时，可以摸一张牌并视为使用一张普通锦囊
    function hanMoTrigger(player) {
        if (!player || !player.isAlive || !hasSkill(player, 'hanMo')) return Promise.resolve();
        const TRICKS = ['无中生有', '过河拆桥', '顺手牵羊', '决斗', '火攻', '南蛮入侵', '万箭齐发', '五谷丰登', '桃园结义'];
        return askWhether(player, '酣墨：是否摸一张牌并视为使用一张普通锦囊？').then(yes => {
            if (!yes) return;
            const c = drawCard(); if (c) player.hand.push(c);
            log(`酣墨：${player.name} 摸了一张牌`);
            const pickHanMoName = () => {
                if (player.isHuman) return requestHumanChoice('酣墨：选择要视为使用的普通锦囊', TRICKS.map(n2 => ({ label: n2, value: n2 })), player);
                // AI：杀多于 2 张时印【决斗】；否则从 无中/万箭/南蛮/顺手 里随机印一张
                const shaCount = player.hand.filter(c2 => SHA_NAMES.includes(c2.name)).length;
                let nm0;
                const outOfTurn = players[currentPlayerIndex] !== player;
                if (outOfTurn) {
                    // 回合外（醉梦给的酒等）：优先顺手牵羊；敌人手牌少于 3 张时优先万箭齐发
                    nm0 = aiLingPickTrick(player, ['万箭齐发', '顺手牵羊'].concat(TRICKS));
                } else if (shaCount > 2) {
                    nm0 = '决斗';
                } else {
                    const pool0 = ['无中生有', '万箭齐发', '南蛮入侵', '顺手牵羊'];
                    nm0 = pool0[Math.floor(io.rng() * pool0.length)];
                }
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    return aiDemoChoice('酣墨：是否摸一张牌并视为使用一张普通锦囊？', ['发动', '不发动'], '发动')
                        .then(() => aiDemoChoice('酣墨：选择要视为使用的普通锦囊', TRICKS, nm0))
                        .then(() => { aiDemoBusy = false; return nm0; });
                }
                return Promise.resolve(nm0);
            };
            return pickHanMoName()
                .then(nm => {
                    if (!nm) return;
                    log(`酣墨：${player.name} 视为使用【${nm}】`);
                    if (!player._hanMoUsedTricksThisTurn) player._hanMoUsedTricksThisTurn = [];
                    if (player._hanMoUsedTricksThisTurn.indexOf(nm) === -1) player._hanMoUsedTricksThisTurn.push(nm);
                    // 虚拟锦囊不进入手牌（只是"视为使用"）
                    return useCardAsPlayer(player, { name: nm, suit: '', point: '', type: 'trick', virtual: true });
                });
        });
    }

    // 遗计：结束阶段 / 受到伤害后 —— 看牌堆顶4张或手牌最多角色的手牌，至多3张交给任意角色
    function yiJi(player, whenLabel) {
        if (!player || !player.isAlive || !hasSkill(player, 'yiJi')) return Promise.resolve();
        if (player._yiJiBusy) return Promise.resolve();
        player._yiJiBusy = true;
        const finish = function () { player._yiJiBusy = false; refreshUI(); };
        return askWhether(player, `${player.name} · 遗计（${whenLabel}）：是否发动？`).then(function (yes) {
            if (!yes) { finish(); return; }
            // 选项2："手牌最多的角色"——**包含自己**（自己手牌最多/并列最多时也能选自己）
            const alive = players.filter(p => p.isAlive);
            const maxHand = alive.slice().sort((a, b) => {
                if (b.hand.length !== a.hand.length) return b.hand.length - a.hand.length;
                return (a.id === player.id ? -1 : 1);   // 并列时优先自己
            })[0];
            const opts = [{ label: '查看牌堆顶的四张牌', value: 'deck' }];
            if (maxHand && maxHand.hand.length > 0) {
                opts.push({ label: `查看 ${maxHand.name} 的手牌（${maxHand.hand.length} 张）`, value: 'hand' });
            }
            const pickYiJiRegion = () => {
                if (player.isHuman) return requestHumanChoice('遗计：选择要查看的区域', opts, player);
                // AI：敌人手牌多（≥4 张）时优先查看敌人手牌，否则看牌堆顶
                if (maxHand && maxHand.isAlive && aiIsEnemy(player, maxHand) && maxHand.hand.length >= 4) return Promise.resolve('hand');
                return Promise.resolve('deck');
            };
            return pickYiJiRegion().then(function (src) {
                if (!src) { finish(); return; }
                let pool = [], fromDeck = false, owner = null;
                if (src === 'deck') {
                    fromDeck = true;
                    for (let i = 0; i < 4; i++) { const c = drawCard(); if (c) pool.push(c); }
                } else {
                    owner = maxHand; pool = maxHand.hand.slice();
                }
                if (!pool.length) { log('遗计：没有可查看的牌'); finish(); return; }
                log(`遗计：${player.name} 查看${fromDeck ? '牌堆顶' : owner.name + ' 的'} ${pool.length} 张牌`);
                const pickYiJiCards = () => player.isHuman
                    ? requestHumanMultiSelect(player, pool, Math.min(3, pool.length), '遗计：选择至多三张牌（可一张不选 = 放弃）', true, 3)
                    : Promise.resolve(pool.slice().sort((a, b) => aiCardValue(b) - aiCardValue(a)).slice(0, Math.min(3, pool.length)));
                return pickYiJiCards().then(function (sel) {
                    const picked = (sel || []).slice(0, 3);
                    const giveBack = function () {
                        if (!fromDeck) return;
                        // 牌堆顶是数组尾部：没送出去的牌按原顺序放回牌堆顶
                        for (let i = pool.length - 1; i >= 0; i--) {
                            const c = pool[i];
                            if (picked.indexOf(c) === -1) deckPile.push(c);
                        }
                    };
                    if (!picked.length) { giveBack(); log('遗计：放弃了分配'); finish(); return; }
                    const pickYiJiTarget = () => {
                        if (player.isHuman) return requestHumanChoice('遗计：把这些牌交给谁？',
                            players.filter(p => p.isAlive).map(p => ({ label: p.name + (p.id === player.id ? '（自己）' : ''), value: p })),
                            player);
                        // AI：给自己或友方（优先手牌较少的友方）
                        const friends = players.filter(p => p.isAlive && (p.id === player.id || aiIsFriend(player, p)));
                        const tf = friends.slice().sort((a, b) => a.hand.length - b.hand.length)[0] || player;
                        return Promise.resolve(tf);
                    };
                    return pickYiJiTarget().then(function (target) {
                            if (!target) target = player;
                            picked.forEach(function (c) {
                                if (fromDeck) {
                                    const i = deckPile.indexOf(c);
                                    if (i !== -1) deckPile.splice(i, 1);
                                } else {
                                    const i = owner.hand.indexOf(c);
                                    if (i !== -1) owner.hand.splice(i, 1);
                                }
                                target.hand.push(c);
                            });
                            giveBack();
                            log(`遗计：${player.name} 将 ${picked.length} 张牌交给了 ${target.name}`);
                            finish();
                            noteBulkGain(target, picked.length, '遗计');
                        });
                });
            });
        });
    }

    function markCardAsFu(player, card) {
        card.isFu = true;
        card._origName = card.name;
        const candidates = FU_CANDIDATES.filter(x => x !== card.name);
        card.fu = candidates[Math.floor(io.rng() * candidates.length)];
        log(`${player.name} 将 ${card.name} 标记为赋（赋名：${card.fu}）`);
    }
    // 竹的锁定触发：某角色使用牌后
    function triggerZhuOnUse(user) {
        if (!user || !user.isAlive) return;
        // 检查 user 判定区是否有竹
        const zhuIdx = user.judgeArea.findIndex(c => c.isZhu);
        if (zhuIdx === -1) return;
        const xiaoBai = findSkillHolder('zhu');
        if (xiaoBai && user.id === xiaoBai.id) {
            // 使用者是小白 → 摸一张
            const c = drawCard(); if (c) user.hand.push(c);
            log(`【竹】：${user.name} 摸一张牌`);
        } else {
            // 使用者不是小白 → 随机弃一张手牌
            if (user.hand.length > 0) {
                const ci = Math.floor(io.rng() * user.hand.length);
                const c = user.hand.splice(ci, 1)[0];
                discardPile.push(c); recordDiscard(user, c); onMagneticCardLeaveHand(user, c); onCardLeaveHand(user, c);
                log(`【竹】：${user.name} 随机弃置一张牌`);
            }
        }
        // 随机将判定区一张竹移动给下家
        const zhuCards = user.judgeArea.filter(c => c.isZhu);
        if (zhuCards.length > 0) {
            const zc = zhuCards[Math.floor(io.rng() * zhuCards.length)];
            const zi = user.judgeArea.indexOf(zc);
            if (zi !== -1) user.judgeArea.splice(zi, 1);
            // 找下家
            const n = players.length;
            for (let step = 1; step <= n; step++) {
                const idx = (user.id + step) % n;
                if (players[idx].isAlive && players[idx].id !== user.id) {
                    players[idx].judgeArea.push(zc);
                    log(`【竹】从 ${user.name} 移动到 ${players[idx].name} 的判定区`);
                    break;
                }
            }
        }
        refreshUI();
    }
    // 反天前置检查：老靳被角色指定为唯一目标时，拼点必须先于“使用牌指定目标时”的其它效果（如清颂）
    function fanTianPrecheck(player, usedCard, targetIds) {
        try {
            if (!player || !usedCard || !Array.isArray(targetIds) || targetIds.length !== 1) return false;
            const _tid = targetIds[0];
            const _t = players.find(pp => pp.id === _tid);
            if (!_t || !_t.isAlive || _t.id === player.id || !hasSkill(_t, 'fanTian')) return false;
            const nm = usedCard.name;
            if (SHA_NAMES.includes(nm)) return true;
            if (usedCard._asSha) return true;   // 极剿等把任意牌当作【杀】使用
            return ['决斗', '火攻', '顺手牵羊', '过河拆桥', '乐不思蜀', '兵粮寸断', '借刀杀人'].indexOf(nm) !== -1;
        } catch (e) { return false; }
    }
    // 反天拼点结束后（没赢）才补做被挂起的 onCardUsed 其余效果
    function fanTianDeferredFlush(player) {
        if (!player || !player._fanTianDeferred) return;
        const _d = player._fanTianDeferred;
        player._fanTianDeferred = null;
        onCardUsedCore(player, _d.isSelfTarget, _d.usedCard, _d.targetIds);
    }
    // 反天赢了：取消目标，被挂起的效果不再执行
    function fanTianDeferredDrop(player) {
        if (player) player._fanTianDeferred = null;
    }
    function onCardUsed(player, isSelfTarget, usedCard, targetIds) {
        if (fanTianPrecheck(player, usedCard, targetIds)) {
            player._fanTianDeferred = { isSelfTarget: isSelfTarget, usedCard: usedCard, targetIds: targetIds.slice() };
            return;
        }
        onCardUsedCore(player, isSelfTarget, usedCard, targetIds);
    }
    function onCardUsedCore(player, isSelfTarget, usedCard, targetIds) {

        // 涛进：重铸 X 张后，接下来使用的 X 张牌不能被响应
        if (player) {
            if (hasSkill(player, 'taoJin') && (player.taoJinFreeResponses || 0) > 0) {
                player.taoJinShield = true;
                player.taoJinFreeResponses--;
                log(`涛进：${player.name} 这张牌不能被响应（剩余 ${player.taoJinFreeResponses} 张）`);
            } else if (player.taoJinShield) {
                player.taoJinShield = false;
            }
        }
        player.cardsUsedCount = (player.cardsUsedCount || 0) + 1;
        player.pingDingUsedCards = (player.pingDingUsedCards || 0) + 1;
        // 孙悟空·金箍：锁定技，本回合能结算的牌数 = 已损失体力；使用体力张牌后回合结束（跳过剩余阶段）
        if (player && player.isAlive && hasSkill(player, 'jinGu') && (player.cardsUsedCount || 0) >= player.hp) {
            gameSetTimeout(() => {
                if (!gameStarted) return;
                if (players[currentPlayerIndex] !== player || !player.isAlive) return;
                if (currentPhase === '出牌阶段') {
                    log(`金箍：${player.name} 本回合已使用 ${player.cardsUsedCount} 张牌（体力 ${player.hp}），回合结束`);
                    // 回合强制结束时也触发铜头的失去体力；这个专属体流不能被铜头防止
                    if (hasSkill(player, 'tongTou')) tongTouEndPlay(player, { forceLoss: true });
                    currentPhase = '结束阶段'; enterEndPhase();
                }
            }, 600);
        }
        // 武诸葛·情势：AI 使用牌时自动判断发动（人类在 useSelectedCard 里单独触发）
        if (player && !player.isHuman && hasSkill(player, 'qingShi')) qingShiTry(player, usedCard);
        lieNegateDeclined = null;   // 搏烈：新的一张牌，允许重新询问
        // 威董卓：犷勇（使用牌指定目标后）
        guangYongOnCardUsed(player, isSelfTarget, targetIds);
        // 威董卓：据陲（连招：装备牌之后使用锦囊牌；必须在更新 lastUsedType 之前判断）
        juChuiOnCardUsed(player, usedCard, targetIds);
        // 409：望色（唯一目标指向）/ 權空（类别与上一张不同）
        wangSeOnCardUsed(player, usedCard, targetIds);
        quanKongOnPlayed(player, usedCard);
        // 令：记录本回合用过的普通锦囊（醉夢选项2要用）
        try {
            const nm0 = usedCard && usedCard.name;
            if (nm0 && usedCard.type === 'trick' && ['乐不思蜀','兵粮寸断','闪电'].indexOf(nm0) === -1) {
                if (!player._usedTrickNames) player._usedTrickNames = [];
                if (player._usedTrickNames.indexOf(nm0) === -1) player._usedTrickNames.push(nm0);
            }
        } catch (e) {}
        // 令：醉夢（目标的用牌/出牌触发）
        try { if (player && player._zuiMengActive) zuiMengOnTargetCardUsed(player); } catch (e) {}
        // 程浩志：鼠掘（出牌阶段指定目标的上下限调整）
        shuJueOnCardUsed(player, isSelfTarget, targetIds);
        // 陈中江：清颂（指定唯一目标时比较体力上限与手牌数）
        qingSongOnCardUsed(player, targetIds);
        // 传说黄月英：灵心（使用锦囊牌时摸一张并从牌堆随机获得一张基本牌）
        try { lingXinOnCardUsed(player, usedCard); } catch (e) { console.error('[lingXin]', e); }
        // 曹秀康：投颂（每使用两张类别不同的牌触发）
        touSongOnCardUsed(player, usedCard);
        // 异沈烬：神喝（每回合每种花色首次使用牌时）
        shenHeOnCardUsed(player, usedCard);
        // 异沈烬：神杀改为在 resolveSha 结算完成后链式追加（见 shenShaChain）
        // 记录本张牌的目标（神旋判定"上家"用）
        lastCardTargetIds = Array.isArray(targetIds) ? targetIds.slice() : [];
        // 狸逝冥：渭水（有渭水标记时使用牌摸两张）
        weiShuiOnUse(player);
        // 封天：被标记者本回合首次使用某种牌名的牌 → 视为对其使用【杀】
        if (player) fengTianCheck(player, 'use', usedCard ? usedCard.name : null);
        // zzk·搏烈：消耗1点后的"令一张牌无效"在 askWuxie / askResponse 里拦截
        player.lastUsedType = usedCard ? usedCard.type : null;
        // 【技能·奂舞】记录每张牌的目标集合（检查相邻两张：先者指定他人、后者指定自己）
        if (hasSkill(player, 'huanWu') && player.isAlive) {
            if (!player.huanwuRecent) player.huanwuRecent = [];
            player.huanwuRecent.push(targetIds || []);
            if (player.huanwuRecent.length > 2) player.huanwuRecent.shift();   // 只保留最近两张
            if (player.huanwuRecent.length >= 2) {
                const t1 = player.huanwuRecent[0], t2 = player.huanwuRecent[1];
                // 判断：t1 有别人，t2 有自己
                const firstHasOther = t1.some(id => id !== player.id);
                const secondHasSelf = t2.includes(player.id);
                if (firstHasOther && secondHasSelf && !huanwuLock) {
                    player.huanwuRecent = [];
                    gameSetTimeout(() => triggerHuanWu(player), 600);
                }
            }
        }

        // 竹的锁定触发
        triggerZhuOnUse(player);
        if (hasSkill(player, 'wenLan') && usedCard) {
            let info;
            if (usedCard.isFu) {
                info = { isFu: true, origName: usedCard._origName || usedCard.name, fuName: usedCard.fu };
                // 清除残留（若之前有）
                usedCard._wasFu = false;
            } else if (usedCard._wasFu) {
                info = { isFu: true, origName: usedCard._lastOrig, fuName: usedCard._lastFu };
                usedCard._wasFu = false;   // 用掉后清残留
            } else {
                info = { isFu: false, origName: usedCard.name, fuName: null };
            }
            if (!player.recentUsed) player.recentUsed = [];
            player.recentUsed.push(info);
            if (player.recentUsed.length >= 2) {
                const pair = player.recentUsed.splice(0, 2);
                gameSetTimeout(() => wenLanCheck(player, pair), 400);
            }
        }
    }

    // 奂舞交换牌：AI 给牌——不给桃/武器/能用的锦囊，满足条件时优先给磁牌
    function aiHuanWuGiveCard(giver, receiver) {
        if (!giver || !giver.hand || giver.hand.length === 0) return null;
        const _forbid = (c) => {
            if (c.name === '桃') return true;
            if (c.type === 'equip' && c.subType === 'weapon') return true;
            if (c.type === 'trick' && canUseAsOriginal(giver, c)) return true;
            return false;
        };
        let pool = giver.hand.filter(c => !_forbid(c));
        if (pool.length === 0) pool = giver.hand.slice();
        const mags = pool.filter(c => c.magnetic);
        const finalPool = mags.length ? mags : pool;
        return finalPool.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b))[0];
    }
    function triggerHuanWu(leBai) {
        return new Promise((resolve) => {
            huanwuLock = true;
            log(`${leBai.name} 发动【奂舞】`);
            const aliveAll = players.filter(p => p.isAlive);
            if (aliveAll.length < 2) { huanwuLock = false; resolve(); return; }
            const chooseTwo = () => {
                if (leBai.isHuman) {
                    const pickOne = (exclude) => new Promise(res => { const opts = aliveAll.filter(p => !exclude.includes(p)).map(p => ({ label: p.name, value: p })); requestHumanChoice('奂舞：请选择一名角色', opts).then(v => res(v || null)); });
                    pickOne([]).then(p1 => { if (!p1) { huanwuLock = false; resolve(); return; } pickOne([p1]).then(p2 => { if (!p2) { huanwuLock = false; resolve(); return; } runHuanWu(leBai, p1, p2).then(() => { huanwuLock = false; resolve(); }); }); });
                } else {
                    const enemies = aliveAll.filter(p => p.id !== leBai.id && aiIsEnemy(leBai, p)).sort((a, b) => aiThreatOf(b) - aiThreatOf(a));
                    const p1 = enemies[0] || aliveAll.find(p => p.id !== leBai.id) || aliveAll[0];
                    const p2 = enemies[1] || aliveAll.find(p => p.id !== p1.id) || null;
                    if (!p2) { huanwuLock = false; resolve(); return; }
                    if (gameMode === 'ai') {
                        aiDemoBusy = true;
                        aiDemoChoice('奂舞：选择两名角色（互换一张手牌）', aliveAll.map(p => p.name), [p1.name, p2.name]).then(() => {
                            aiDemoBusy = false;
                            runHuanWu(leBai, p1, p2).then(() => { huanwuLock = false; resolve(); });
                        });
                    } else runHuanWu(leBai, p1, p2).then(() => { huanwuLock = false; resolve(); });
                }
            };
            chooseTwo();
        });
    }

    function runHuanWu(leBai, A, B) {
        return new Promise((resolve) => {
            const doExchange = () => new Promise(res => {
                if (A.hand.length === 0 || B.hand.length === 0) { log('奂舞：交换取消（有一方无手牌）'); res(); return; }
                const aPick = A.isHuman ? requestHumanChoice(`奂舞：选择给 ${B.name} 一张手牌`, A.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}${c.magnetic ? ' 🧲' : ''}`, value: c }))) : Promise.resolve(aiHuanWuGiveCard(A, B));
                aPick.then(aCard => {
                    if (!aCard) { res(); return; }
                    const bPick = B.isHuman ? requestHumanChoice(`奂舞：选择给 ${A.name} 一张手牌`, B.hand.map(c => ({ label: `${c.suit}${c.point} ${c.name}${c.magnetic ? ' 🧲' : ''}`, value: c }))) : Promise.resolve(aiHuanWuGiveCard(B, A));
                    bPick.then(bCard => {
                        if (!bCard) { res(); return; }
                        const ai = A.hand.indexOf(aCard); if (ai !== -1) A.hand.splice(ai, 1);
                        const bi = B.hand.indexOf(bCard); if (bi !== -1) B.hand.splice(bi, 1);
                        onMagneticCardLeaveHand(A, aCard);
                        onMagneticCardLeaveHand(B, bCard);
                        A.hand.push(bCard); B.hand.push(aCard);
                        log(`奂舞：${A.name} 与 ${B.name} 交换了一张手牌`); refreshUI(); res();
                    });
                });
            });
            doExchange().then(() => {
                const decideFirst = () => new Promise(res => { if (leBai.isHuman) { requestHumanChoice('奂舞：决定谁先选', [{ label: `${A.name} 先选`, value: 'A' }, { label: `${B.name} 先选`, value: 'B' }]).then(v => res(v || 'A')); } else { res((aiIsEnemy(leBai, A) && !aiIsEnemy(leBai, B)) ? 'B' : 'A'); } });
                decideFirst().then(first => {
                    const firstP = first === 'A' ? A : B;
                    const secondP = first === 'A' ? B : A;
                    // 乐白易川 AI：优先想要“摸牌(1)”选项；两名对手拿剩下效果中优先级更高的（对手先拿决斗(2)）
                    const _lbPref = !leBai.isHuman ? 1 : 0;
                    const _prefFor = (p) => (!_lbPref ? null : (p.id === leBai.id ? _lbPref : (_lbPref === 3 ? 1 : (_lbPref === 1 ? 2 : 3))));
                    const chooseOption = (p, exclude, pref) => new Promise(res => {
                        const allOpts = [{ label: '1 摸一张牌并增加磁标记', value: 1 }, { label: '2 视为使用一张决斗', value: 2 }, { label: '3 令乐白易川重铸你任意张手牌', value: 3 }];
                        const opts = allOpts.filter(o => !exclude.includes(o.value));
                        const aiPick = (pref != null && opts.some(o => o.value === pref)) ? pref : (([2, 1, 3].find(v => opts.some(o => o.value === v))) || opts[0].value);
                        const go = () => {
                            if (p.isHuman) { requestHumanChoice(`${p.name}：请选择一项`, opts).then(v => res(v || opts[0].value)); }
                            else res(aiPick);
                        };
                        if (gameMode === 'ai') {
                            const pickLabel = opts.find(o => o.value === aiPick).label;
                            aiDemoBusy = true;
                            aiDemoChoice(`${p.name}：请选择一项`, opts.map(o => o.label), pickLabel).then(() => { aiDemoBusy = false; go(); });
                        } else go();
                    });
                    chooseOption(firstP, [], _prefFor(firstP)).then(opt1 => {
                        chooseOption(secondP, [opt1], _prefFor(secondP)).then(opt2 => {
                            const opt3 = [1, 2, 3].find(o => o !== opt1 && o !== opt2);
                            log(`奂舞：${firstP.name} 选择 ${opt1}，${secondP.name} 选择 ${opt2}，${leBai.name} 执行 ${opt3}`);
                            const execOpt = (p, opt) => new Promise(res => {
                                if (opt === 1) { const c = drawCard(); if (c) { c.magnetic = true; p.hand.push(c); log(`${p.name} 摸了一张带磁标记的牌`); } refreshUI(); res(); }
                                else if (opt === 2) {
                                    const enemiesAll = players.filter(x => x.isAlive && x.id !== p.id);
                                    if (enemiesAll.length === 0) { res(); return; }
                                    const pickTarget = () => new Promise(rt => { if (p.isHuman) { requestHumanChoice('奂舞：决斗的目标', enemiesAll.map(x => ({ label: x.name, value: x }))).then(v => rt(v || enemiesAll[0])); } else { rt(aiBestEnemy(p, x => enemiesAll.indexOf(x) >= 0) || enemiesAll[0]); } });
                                    pickTarget().then(t => { if (t) { log(`${p.name} 视为对 ${t.name} 使用决斗`); resolveDuel(p, t).then(() => { refreshUI(); res(); }); } else { res(); } });
                                } else if (opt === 3) {
                                    const doRebuild = () => new Promise(rt => {
                                        const maxN = Math.min(2, p.hand.length);   // 最多重铸两张
                                        if (maxN === 0) { rt(0); return; }
                                        const pickN = () => new Promise(rn => { if (leBai.isHuman) { requestHumanNumber(`奂舞选项3：重铸 ${p.name} 的手牌（最多 2 张）`, 0, maxN).then(v => rn(v)); } else { rn(maxN); } });
                                        pickN().then(n => {
                                            let cnt = 0;
                                            let rebuiltMagnetic = 0;
                                            const poolR = p.hand.slice().sort((x, y) => aiCardValue(x) - aiCardValue(y)).slice(0, n);
                                            for (let i = 0; i < n; i++) { const c = poolR[i]; if (c) { const ci = p.hand.indexOf(c); if (ci !== -1) { if (c.magnetic) rebuiltMagnetic++; p.hand.splice(ci, 1); discardPile.push(c); recordDiscard(p, c); onMagneticCardLeaveHand(p, c); onCardLeaveHand(p, c); cnt++; } } }
                                            log(`乐白易川重铸 ${p.name} 的 ${cnt} 张手牌`);
                                            for (let i = 0; i < cnt; i++) { const c = drawCard(); if (c) p.hand.push(c); }
                                            if (cnt > 0) log(`${p.name} 摸 ${cnt} 张牌`);
                                            if (rebuiltMagnetic > 0) {
                                                const bonus = drawCard(); if (bonus) leBai.hand.push(bonus);
                                                log(`奂舞：重铸了 ${rebuiltMagnetic} 张磁牌，乐白易川额外摸一张牌`);
                                            }
                                            refreshUI(); rt(cnt);
                                        });
                                    });
                                    doRebuild().then(() => { res(); });
                                } else { res(); }
                            });
                            execOpt(firstP, opt1).then(() => { execOpt(secondP, opt2).then(() => { execOpt(leBai, opt3).then(() => { refreshUI(); resolve(); }); }); });
                        });
                    });
                });
            });
        });
    }

    async function resolveSha(user, target, shaCard, isVirtual, isFire, ignoreCountAndRange) {
        // 搏烈：被无效的杀不结算
        if (shaCard && shaCard._negated) { log(`搏烈：【${shaCard.name}】已被无效，不结算`); fanTianDeferredDrop(user); return; }
        // 搏烈（消耗1点）：【杀】也可以被无效
        const negatedByBoLie = await boLieTryNegateCard(shaCard ? shaCard.name : '杀', user);
        if (negatedByBoLie) { log(`搏烈：【${shaCard ? shaCard.name : '杀'}】被无效，不结算`); fanTianDeferredDrop(user); return; }
        // 反天：老靳被角色指定为唯一目标时，可与牌堆顶的牌拼点（赢则取消目标）
        if (target && user && target.id !== user.id && target.isAlive && hasSkill(target, 'fanTian')) {
            const ftWin = await fanTianTry(user, target);
            if (ftWin) { log(`反天：${target.name} 取消了【${shaCard ? shaCard.name : '杀'}】的目标`); fanTianDeferredDrop(user); return; }
        }
        // 反天没赢：继续执行被挂起的“使用牌指定目标时”其余效果
        fanTianDeferredFlush(user);
        // 斩月：在主目标结算之前询问（保证主目标也吃到"无视防具/半血伤害"的 buff）
        await zhanYueTryOnSha(user, target, shaCard);
        await onTargeted(user, target, shaCard.name, shaCard);
        return new Promise((resolve) => {            const shaName = shaCard.name;
            // 翠竹剑效果
            if (user.equipment.weapon && user.equipment.weapon.name === '翠竹剑') {
                const userJudge = user.judgeArea.length;
                const targetJudge = target.judgeArea.length;
                // 判定区牌数 > 你的角色，无法响应你的杀
                if (targetJudge > userJudge) {
                    log(`翠竹剑：${target.name} 判定区牌数(${targetJudge}) > ${user.name}(${userJudge})，无法响应【杀】`);
                    // 直接命中（跳过出闪）
                    // 用标记让 needShanFlow 跳过
                }
                // 判定区牌数 < 你的角色，你摸一张
                if (targetJudge < userJudge) {
                    const c = drawCard(); if (c) user.hand.push(c);
                    log(`翠竹剑：${user.name} 摸一张牌`);
                }
            }
            let damageType = 'normal';
            if (isFire) damageType = 'fire';
            else if (shaName === '火杀') damageType = 'fire';
            else if (shaName === '雷杀') damageType = 'thunder';

            let wineBonus = 0;
            if (user.wineBuff) { wineBonus = 1; user.wineBuff = false; log(`${user.name} 的酒效果生效，杀伤害+1`); }

            showProjectile(user, target, isVirtual ? '杀' : shaName);
            log(`${user.name} 对 ${target.name} 使用${isVirtual ? '【杀】' : shaName}`);

            const leBai = findLeBai();
            if (leBai && target.id === leBai.id && user.id !== leBai.id && hasMagneticCard(user)) {
                if (user.hand.length > 0) { const c = leBai.isHuman ? user.hand[Math.floor(io.rng() * user.hand.length)] : user.hand.slice().sort((x, y) => aiCardValue(y) - aiCardValue(x))[0]; const ci = user.hand.indexOf(c); if (ci !== -1) { user.hand.splice(ci, 1); discardPile.push(c); recordDiscard(user, c); onMagneticCardLeaveHand(user, c); log(`狂磁：${leBai.name} 弃置 ${user.name} 一张手牌（${c.name}）`); } }
            }

            if (!isQingGang(user) && !(shaCard && shaCard._zhanYue)) {   // 斩月：无视防具
                if (hasArmor(target, '仁王盾') && isBlackSha(shaCard)) { log(`${target.name} 的仁王盾使黑色【杀】无效`); refreshUI(); resolve(); return; }
                if (hasArmor(target, '藤甲') && isNormalSha(shaCard)) { log(`${target.name} 的藤甲使普通【杀】无效`); refreshUI(); resolve(); return; }
            }
            // 翠竹剑：判定区牌数 > 用户 → 无法出闪
            let cuiZhuNoShan = false;
            if (user.equipment.weapon && user.equipment.weapon.name === '翠竹剑') {
                const userJudge = user.judgeArea.length;
                const targetJudge = target.judgeArea.length;
                if (targetJudge > userJudge) { cuiZhuNoShan = true; log(`翠竹剑：${target.name} 无法响应【杀】`); }
                if (targetJudge < userJudge) { const c = drawCard(); if (c) user.hand.push(c); log(`翠竹剑：${user.name} 摸一张牌`); }
            }
            const needShanFlow = () => {
                if (fuHaiBlocksResponse(target, user)) { log(`覆海：${target.name} 有「平定」标记，不能响应 ${user.name} 的【杀】`); afterHit(wineBonus); return; }
                if (taoJinBlocksResponse(target, user)) { log(`涛进：${target.name} 不能响应 ${user.name} 的【杀】`); afterHit(wineBonus); return; }
                if (target._jueYanNoResponse) { log(`绝焰：${target.name} 不能响应 ${user.name} 的【${shaName}】`); afterHit(wineBonus); return; }
                if (cuiZhuNoShan) { log(`【杀·命中】${target.name} 因翠竹剑无法响应（不询问出闪）`); afterHit(wineBonus); return; }
                if (hasSkill(user, 'jiQiao') && target.id !== user.id) { log(`机巧：${target.name} 不能响应 ${user.name} 的【${shaName}】`); afterHit(wineBonus); return; }
                const shanCount = target.hand.filter(c => (c.name === '闪' || (c.isFu && c.fu === '闪')) && canUseAsOriginal(target, c)).length;
                log(`【杀·出闪询问】${user.name} → ${target.name}（其手牌可用【闪】${shanCount} 张）`);
                currentShanAttacker = user;   // 极剿：记录本次【杀】的使用者
                askResponse(target, ['闪'], `${user.name} 对你使用【${shaName}】，请打出【闪】`).then(card => {
                    currentShanAttacker = null;
                    if (card) {
                        log(`${target.name} 打出【闪】抵消`);
                        if (hasWeapon(user, '青龙偃月刀')) {
                            const shaOptions = user.hand.filter(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(user, c));
                            if (shaOptions.length > 0) {
                                if (user.isHuman) { requestHumanResponse(user, SHA_NAMES, '是否发动青龙偃月刀追杀？').then(sha2 => { if (sha2) { log(`${user.name} 发动青龙偃月刀追杀`); resolveSha(user, target, sha2, false, false).then(resolve); } else { baoYiOnWeaponSkipped(user, target).then(() => resolve()); } }); }
                                else { const sha2 = aiSpGuanYuHoldOnlySha(user) ? null : aiAutoResponse(user, SHA_NAMES); if (sha2) { log(`${user.name} 发动青龙偃月刀追杀`); resolveSha(user, target, sha2, false, false).then(resolve); } else { resolve(); } }
                                return;
                            }
                        }
                        if (hasWeapon(user, '贯石斧')) {
                            const discardPool = getDiscardPriorityCards(user, 2);
                            if (discardPool.length >= 2) {
                                if (user.isHuman) { requestHumanMultiSelect(user, user.hand.slice(), 2, '是否发动贯石斧？请选择2张手牌弃置（弃置后强制命中）').then(sel => { if (sel && sel.length === 2) { log(`${user.name} 发动贯石斧，弃置2张牌强制命中`); discardHandCards(user, sel); afterHit(wineBonus); } else { baoYiOnWeaponSkipped(user, target).then(() => resolve()); } }); }
                                else if (hasSkill(user, 'fengTian') && user.hand.length <= 2) { resolve(); }
                                else { log(`${user.name} 发动贯石斧，弃置2张牌强制命中`); discardHandCards(user, discardPool); afterHit(wineBonus); }
                                return;
                            }
                        }
                        resolve(); return;
                    } else { log(`${target.name} 未打出【闪】`); afterHit(wineBonus); }
                });
            };

            if (hasArmor(target, '八卦阵') && !isQingGang(user) && !cuiZhuNoShan && !fuHaiBlocksResponse(target, user) && !taoJinBlocksResponse(target, user) && !target._jueYanNoResponse) {
                const doBagua = () => {
                    const result = drawCard();
                    if (!result) { needShanFlow(); return; }
                    discardPile.push(result); recordDiscard(target, result);
                    log(`${target.name} 发动八卦阵判定，结果为 ${result.suit}${result.point} ${result.name}`);
                    showJudgeCardFx(result);
                    afterJudgeHook(target);   // 天妒：判定后（八卦阵也算判定）
                    if (result.suit === '♥' || result.suit === '♦') { log(`${target.name} 八卦阵生效，视为打出【闪】`); resolve(); return; }
                    else { log(`${target.name} 八卦阵判定失败，需正常出闪`); needShanFlow(); }
                };
                if (target.isHuman) {
                    requestHumanChoice(`${target.name} 是否发动【八卦阵】？`, [
                        { label: '发动（判定红色则视为出闪）', value: true },
                        { label: '不发动（正常出闪）', value: false }
                    ], target).then(yes => { if (yes) doBagua(); else needShanFlow(); });
                } else { doBagua(); }
                return;
            }

            needShanFlow();

            function afterHit(wineBonus) {
                log(`【杀·命中结算】${target.name} 开始结算伤害`);
                if (hasWeapon(user, '寒冰剑')) {
                    const targetTotal = target.hand.length + getAllEquipCards(target).length;
                    if (targetTotal >= 2) {
                        const doHanBing = () => {
                            const equips = getAllEquipCards(target);
                            let discarded = 0;
                            equips.forEach(ec => { if (discarded < 2) { removeEquip(target, ec.slot); discardPile.push(ec.card); log(`${target.name} 的装备 ${ec.card.name} 被弃置`); discarded++; } });
                            const handPool = target.hand.slice();
                            for (let i = handPool.length - 1; i >= 0 && discarded < 2; i--) { const c = handPool[i]; discardPile.push(c); recordDiscard(target, c); const hi = target.hand.indexOf(c); if (hi !== -1) target.hand.splice(hi, 1); onMagneticCardLeaveHand(target, c); onCardLeaveHand(target, c); discarded++; }
                            log(`${user.name} 发动寒冰剑，弃置 ${target.name} 共 ${discarded} 张牌`);
                            refreshUI(); resolve();
                        };
                        if (user.isHuman) {
                            requestHumanChoice(`${user.name} 是否发动【寒冰剑】？`, [
                                { label: '发动（防止伤害，弃目标两张牌）', value: true },
                                { label: '不发动（正常造成伤害）', value: false }
                            ]).then(yes => { if (yes) doHanBing(); else { baoYiOnWeaponSkipped(user, target).then(() => dealDamage(wineBonus)); } });
                        } else if (hasSkill(user, 'baoYi') && !(shaCard && shaCard._shuiJie)) {
                            // 戴维 AI 倾向于不发动寒冰剑（触发保义）；但水戒的杀会发动寒冰剑
                            baoYiOnWeaponSkipped(user, target).then(() => dealDamage(wineBonus));
                        } else { doHanBing(); }
                        return;
                    }
                }
                dealDamage(wineBonus);
            }

            function dealDamage(wineBonus) {
                let dmg = 1 + (wineBonus || 0);
                if (hasWeapon(user, '古锭刀') && target.hand.length === 0) { dmg += 1; log(`${user.name} 的古锭刀生效，伤害+1`); }
                // 斩月：伤害为目标的"一半体力"（向上取整）
                if (shaCard && shaCard._zhanYue) {
                    dmg = Math.max(1, Math.ceil((target.hp || 1) / 2));
                    log(`斩月：对 ${target.name} 造成其一半体力（向上取整 ${dmg}）的伤害`);
                }
                log(`【杀·出伤害】${user.name} → ${target.name} ${dmg} 点${shaCard && shaCard._shenShaApplied ? '（神杀追加的第N刀）' : ''}${shaCard && shaCard._fromFengTian ? '（封天）' : ''}${shaCard && shaCard._zhanYue ? '（斩月）' : ''}`);
                doDamage(target, dmg, damageType, user, false, (shaCard && shaCard._whiteFx) ? 'white' : undefined, 'sha');
                if (hasWeapon(user, '麒麟弓')) {
                    const horses = [];
                    if (target.equipment.jia1) horses.push({ slot: 'jia1', card: target.equipment.jia1 });
                    if (target.equipment.jian1) horses.push({ slot: 'jian1', card: target.equipment.jian1 });
                    if (horses.length > 0 && target.isAlive) {
                        const doQiLin = (chosen) => { if (chosen) { removeEquip(target, chosen.slot); discardPile.push(chosen.card); log(`${user.name} 发动麒麟弓，弃置 ${target.name} 的 ${chosen.card.name}`); } refreshUI(); resolve(); };
                        if (user.isHuman) {
                            const opts = horses.map(h2 => ({ label: '弃置 ' + h2.card.name, value: h2 }));
                            opts.push({ label: '不发动', value: null });
                            requestHumanChoice(`${user.name} 是否发动【麒麟弓】？`, opts).then(v => {
                                if (v && v.card) { doQiLin(v); } else { baoYiOnWeaponSkipped(user, target).then(() => doQiLin(null)); }
                            });
                        } else { doQiLin(horses[0]); }
                        return;
                    }
                }
                resolve();
            }
        }).then(() => {
            // 神杀：本张【杀】彻底结算完（含出闪/各类响应流程）后，再决定是否追加结算
            shenShaChain(user, shaCard, target);
        });
    }

    async function resolveDuel(user, target, duelOpts = {}) {
        await onTargeted(user, target, '决斗');
        return new Promise((resolve) => {
            log(`${user.name} 对 ${target.name} 发起决斗`);
            let current = target;
            let opponent = user;
            const step = () => {
                if (!current.isAlive || !opponent.isAlive) { resolve(); return; }
                if (duelOpts && duelOpts.noShaId !== undefined && current.id === duelOpts.noShaId) {
                    log(`耀武：${current.name} 不能打出【杀】响应此【决斗】`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                if (fuHaiBlocksResponse(current, opponent)) {
                    log(`覆海：${current.name} 有「平定」标记，不能响应 ${opponent.name} 的【决斗】`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                if (taoJinBlocksResponse(current, opponent)) {
                    log(`涛进：${current.name} 不能响应 ${opponent.name} 的【决斗】`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                if (hasSkill(user, 'jiQiao') && current.id !== user.id) {
                    log(`机巧：${current.name} 不能打出【杀】响应 ${user.name} 的【决斗】`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                if (current._jueYanNoResponse) {
                    log(`绝焰：${current.name} 不能响应 ${opponent.name} 的【决斗】`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                // 妖沈烬 AI 炎锋印【决斗】：被发起决斗的一方故意输（不打出【杀】）——
                // 对手向妖沈烬发起的决斗由妖沈烬输，妖沈烬向对手发起的决斗由对手输，从而双方都受伤
                if (yaoYanFengCtx && (user.id === yaoYanFengCtx.selfId || user.id === yaoYanFengCtx.tId) && current.id === target.id) {
                    log(`${current.name} 故意不打出【杀】（炎锋决斗）`);
                    doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                    kuangHuaOnDuelDamage(opponent, current);
                    resolve(); return;
                }
                askResponse(current, SHA_NAMES, `${opponent.name} 对你发起决斗，请打出【杀】`).then(card => {
                    if (card) { log(`${current.name} 打出【${card.name}】`); [current, opponent] = [opponent, current]; refreshUI(); gameSetTimeout(step, 400); }
                    else {
                        log(`${current.name} 未打出【杀】`);
                        doDamage(current, 1, 'normal', opponent, false, undefined, 'duel');
                        // 程浩志·狂化：决斗造成伤害 → 摸牌并翻面
                        kuangHuaOnDuelDamage(opponent, current);
                        resolve();
                    }
                });
            };
            step();
        });
    }

    function resolveAreaEffect(user, cardName) {
        return new Promise((resolve) => {
            const needCards = cardName === '南蛮入侵' ? SHA_NAMES : ['闪'];
            const needLabel = cardName === '南蛮入侵' ? '杀' : '闪';
            const targets = players.filter(p => p.id !== user.id && p.isAlive && !pingDingBlocksTarget(user, p));
            let i = 0;
            const next = () => {
                if (i >= targets.length) { resolve(); return; }
                const p = targets[i++];
                if (!p.isAlive) { next(); return; }
                onTargeted(user, p, cardName).then(() => {
                    if (hasArmor(p, '藤甲')) { log(`${p.name} 的藤甲使【${cardName}】无效`); refreshUI(); gameSetTimeout(next, 400); return; }
                    askWuxie(cardName, p, user, 'negative').then(negated => {
                        if (negated) { refreshUI(); gameSetTimeout(next, 400); return; }
                        if (fuHaiBlocksResponse(p, user)) { log(`覆海：${p.name} 有「平定」标记，不能响应 ${user.name} 的【${cardName}】`); doDamage(p, 1, 'normal', user); refreshUI(); gameSetTimeout(next, 400); return; }
                        if (taoJinBlocksResponse(p, user)) { log(`涛进：${p.name} 不能响应 ${user.name} 的【${cardName}】`); doDamage(p, 1, 'normal', user); refreshUI(); gameSetTimeout(next, 400); return; }
                        if (hasSkill(user, 'jiQiao')) { log(`机巧：${p.name} 不能响应 ${user.name} 的【${cardName}】`); doDamage(p, 1, 'normal', user); refreshUI(); gameSetTimeout(next, 400); return; }
                        if (p._jueYanNoResponse) { log(`绝焰：${p.name} 不能响应 ${user.name} 的【${cardName}】`); doDamage(p, 1, 'normal', user); refreshUI(); gameSetTimeout(next, 400); return; }
                        const reason = `${user.name} 使用【${cardName}】，请打出【${needLabel}】`;
                        askResponse(p, needCards, reason).then(card => {
                            if (card) { log(`${p.name} 打出【${card.name}】`); }
                            else { log(`${p.name} 未打出【${needLabel}】`); doDamage(p, 1, 'normal', user); }
                            refreshUI(); gameSetTimeout(next, 400);
                        });
                    });
                });
            };
            next();
        });
    }

    function useTaoYuan(user) {
        return new Promise((resolve) => {
            const targets = players.filter(p => p.isAlive && p.hp < p.maxHp && !pingDingBlocksTarget(user, p));
            log(`${user.name} 使用桃园结义，未满血角色：${targets.map(p => p.name).join('、') || '无'}`);
            let i = 0;
            const next = () => {
                if (i >= targets.length) { resolve(); return; }
                const p = targets[i++];
                if (!p.isAlive || p.hp >= p.maxHp) { next(); return; }
                fuHaiTryDraw(user, p);
                askWuxie('桃园结义', p, user, 'positive').then(negated => {
                    if (negated) { refreshUI(); gameSetTimeout(next, 400); return; }
                    if (mingHongCancel(p, 'heal')) { gameSetTimeout(next, 400); return; }   // 明洪：回复被取消
                    p.hp = Math.min(p.maxHp, p.hp + 1);
                    log(`${p.name} 回复1点体力（当前${p.hp}/${p.maxHp}）`);
                    refreshUI(); gameSetTimeout(next, 400);
                });
            };
            next();
        });
    }

    async function useJieDao(user, A) {
        await onTargeted(user, A, '借刀杀人');
        return new Promise((resolve) => {
            const validTargets = players.filter(p => p.isAlive && p.id !== A.id && getDistance(A, p) <= getAttackRange(A));
            if (validTargets.length === 0) { log(`${A.name} 攻击范围内没有目标，借刀杀人无效`); resolve(); return; }
            const pickTarget = () => new Promise(rt => {
                if (user.isHuman) { requestHumanChoice(`借刀杀人：选择 ${A.name} 的目标`, validTargets.map(p => ({ label: p.name, value: p }))).then(v => rt(v || null)); }
                else { const enemyOfA = validTargets.filter(p => p.identity !== A.identity); rt(enemyOfA.length > 0 ? enemyOfA[0] : validTargets[0]); }
            });
            pickTarget().then(T => {
                if (!T) { resolve(); return; }
                log(`借刀杀人：令 ${A.name} 对 ${T.name} 使用杀`);
                const decide = () => new Promise(rt => {
                    if (hasSkill(user, 'jiQiao') && A.id !== user.id) { log(`机巧：${A.name} 不能打出【杀】响应 ${user.name} 的【借刀杀人】`); rt(false); return; }
                    if (A.isHuman) {
                        const hasSha = A.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(A, c));
                        if (!hasSha) { rt(false); return; }
                        requestHumanChoice(`是否对 ${T.name} 使用【杀】？（不出则交出武器）`, [{ label: '出杀', value: true }, { label: '不出杀', value: false }]).then(v => rt(!!v));
                    } else {
                        const hasSha = A.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(A, c));
                        const sameCamp = (A.identity === T.identity);
                        rt(hasSha && !sameCamp);
                    }
                });
                decide().then(doSha => {
                    if (doSha) {
                        const si = A.hand.findIndex(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(A, c));
                        if (si !== -1) {
                            const sha = A.hand.splice(si, 1)[0]; discardPile.push(sha); recordDiscard(A, sha);
                            resolveSha(A, T, sha, false, false).then(() => { refreshUI(); resolve(); });
                            return;
                        }
                    }
                    const w = A.equipment.weapon;
                    if (w) { const old = removeEquip(A, 'weapon'); if (old) { user.hand.push(old); log(`${user.name} 获得 ${A.name} 的武器 ${old.name}`); } }
                    refreshUI(); resolve();
                });
            });
        });
    }

    function useWuGu(user) {
        return new Promise((resolve) => {
            const alivePlayers = players.filter(p => p.isAlive);
            const count = alivePlayers.length;
            const pool = [];
            for (let i = 0; i < count; i++) { const c = drawCard(); if (c) pool.push(c); }
            log(`${user.name} 使用五谷丰登，亮出 ${pool.length} 张牌`);
            log(`亮牌：${pool.map(c => c.suit + c.point + c.name).join('、')}`);
            const order = [];
            const n = players.length;
            for (let step = 0; step < n; step++) { const idx = (user.id + step) % n; if (players[idx].isAlive && !pingDingBlocksTarget(user, players[idx])) order.push(players[idx]); }
            let oi = 0;
            const next = () => {
                if (oi >= order.length || pool.length === 0) { pool.forEach(c => discardPile.push(c)); if (pool.length > 0) log(`五谷丰登剩余 ${pool.length} 张牌进入弃牌堆`); resolve(); return; }
                const p = order[oi++];
                if (!p.isAlive) { next(); return; }
                fuHaiTryDraw(user, p);
                askWuxie('五谷丰登', p, user, 'negative').then(negated => {
                    if (negated) { refreshUI(); gameSetTimeout(next, 400); return; }
                    if (pool.length === 0) { gameSetTimeout(next, 400); return; }
                    if (p.isHuman) { requestHumanPickFromPool(p, pool).then(chosen => { if (chosen) { const realIdx = pool.indexOf(chosen); if (realIdx !== -1) pool.splice(realIdx, 1); p.hand.push(chosen); log(`${p.name} 获得 ${chosen.suit}${chosen.point} ${chosen.name}`); } refreshUI(); gameSetTimeout(next, 400); }); }
                    else { const chosen = aiPickFromPool(pool); if (chosen) { const realIdx = pool.indexOf(chosen); if (realIdx !== -1) pool.splice(realIdx, 1); p.hand.push(chosen); log(`${p.name} 获得 ${chosen.suit}${chosen.point} ${chosen.name}`); } refreshUI(); gameSetTimeout(next, 400); }
                });
            };
            next();
        });
    }

    function requestHumanPickFromPool(player, pool) {
        // 接缝：外部接管（联机/无头引擎）
        if (io.askOverride) return io.askOverride('pickFromPool', { player, pool: pool || [] });
        return new Promise((resolve) => {
            if (!pool || pool.length === 0) { resolve(null); return; }
            pauseGame();
            const prefix = (gameMode !== 'pve' && player.name) ? `【${player.name}】` : '';
            const modal = document.createElement('div'); modal.className = 'response-modal';
            let html = `<h3>${prefix}五谷丰登：请选择一张牌获得</h3><p>从亮出的牌中选一张</p><div class="response-cards">`;
            pool.forEach((c, i) => { html += `<div class="response-card" data-idx="${i}">${c.suit}${c.point} ${c.name}</div>`; });
            html += `</div>`; modal.innerHTML = html;
            const cleanup = () => { modal.remove(); };
            modal.querySelectorAll('.response-card').forEach(el => { el.addEventListener('click', () => { const idx = parseInt(el.dataset.idx); cleanup(); resumeGame(); resolve(pool[idx]); }); });
            document.body.appendChild(modal);
        });
    }

    function aiPickFromPool(pool) {
        if (!pool || pool.length === 0) return null;
        const priority = ['兵粮寸断', '乐不思蜀', '桃', '无中生有', '顺手牵羊', '无懈可击'];
        for (const name of priority) { const found = pool.find(c => c.name === name); if (found) return found; }
        return pool.reduce((a, b) => aiCardValue(b) > aiCardValue(a) ? b : a);
    }

    async function useHuoGong(user, target) {
        await onTargeted(user, target, '火攻');
        return new Promise((resolve) => {
            if (isLuanFengTurn()) { log(`鸾凤回合内禁止弃牌，火攻对 ${target.name} 无效`); resolve(); return; }
            askWuxie('火攻', target, user, 'negative').then(negated => {
                if (negated) { resolve(); return; }
                if (hasSkill(user, 'jiQiao') && target.id !== user.id) { log(`机巧：${target.name} 不能响应 ${user.name} 的【火攻】`); resolve(); return; }
                if (user === target && !user.isHuman) { log(`${user.name} 对自身使用火攻，只用于触发效果，不弃牌造成伤害`); resolve(); return; }
                if (!target.isAlive || target.hand.length === 0) { resolve(); return; }
                const showPromise = target.isHuman
                    ? requestHumanShow(target, `${user.name} 对你使用火攻，请展示一张手牌`).then(card => { if (card) log(`${target.name} 展示了 ${card.suit}${card.point} ${card.name}`); return card; })
                    : Promise.resolve((() => {
                        const counts = {}; user.hand.forEach(c => { counts[c.suit] = (counts[c.suit] || 0) + 1; });
                        const card = target.hand.find(c => !counts[c.suit]) || target.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b))[0];
                        log(`${target.name} 展示了 ${card.suit}${card.point} ${card.name}`); return card;
                    })());
                showPromise.then(shown => {
                    if (!shown) { resolve(); return; }
                    const discardOptions = user.hand.filter(c => c.suit === shown.suit && canUseAsOriginal(user, c));
                    if (discardOptions.length === 0) { log(`${user.name} 没有同花色手牌可弃，火攻无效`); resolve(); return; }
                    const doDiscard = user.isHuman
                        ? requestHumanDiscard(user, discardOptions, `火攻：请弃置一张 ${shown.suit} 花色的手牌`)
                        : Promise.resolve((() => { const card = discardOptions.reduce((a, b) => aiCardValue(b) < aiCardValue(a) ? b : a); const ri = user.hand.indexOf(card); if (ri !== -1) { user.hand.splice(ri, 1); discardPile.push(card); recordDiscard(user, card); onMagneticCardLeaveHand(user, card); onCardLeaveHand(user, card); } log(`${user.name} 弃置了 ${card.suit}${card.point} ${card.name}`); return card; })());
                    doDiscard.then(dc => { if (dc) { log(`火攻对 ${target.name} 造成1点火焰伤害`); doDamage(target, 1, 'fire', user); } else { log(`${user.name} 未弃牌，火攻无效`); } refreshUI(); resolve(); });
                });
            });
        });
    }

    // ===== 濒死弹窗优先级最高：濒死期间其他弹窗排队等待 =====
    function endDyingModal() {
        if (!dyingModalActive) return;
        dyingModalActive = false;
        setTimeout(() => {
            if (dyingModalActive || pendingModalQueue.length === 0) return;
            const fn = pendingModalQueue.shift();
            try { fn(); } catch (e) { console.error('pendingModal error', e); }
        }, 250);
    }

    function startDyingCheck(dyingPlayer) {
        if (!dyingPlayer.isAlive) return;
        if (dyingPlayer._dyingInProgress) { log(`${dyingPlayer.name} 濒死结算进行中，忽略重复触发`); return; }
        dyingPlayer._dyingInProgress = true;
        // 注意：这里不能立刻打开 dyingModalActive，否则神霈询问会被自己排队卡死；
        // 真正需要屏蔽其他弹窗的时机是"濒死弹窗"出现时（见 continueDying）
        dyingPlayer.dyingCount = (dyingPlayer.dyingCount || 0) + 1;
        log(`${dyingPlayer.name} 进入濒死状态（本局第 ${dyingPlayer.dyingCount} 次）`); refreshUI();
        if (hasSkill(dyingPlayer, 'shenPei') && !dyingPlayer.usedShenPei) {
            const doShenPei = () => new Promise(res => {
                if (dyingPlayer.isHuman) { requestHumanChoice('神霈：是否发动？（限定技）', [{ label: '发动', value: true }, { label: '不发动', value: false }]).then(v => { if (v) { shenPei(dyingPlayer).then(() => res(true)); } else res(false); }); }
                else {
                    // AI：吃桃优先于神霈；没有桃时必开神霈，或体力值+桃数仍小于0时也直接开神霈
                    const _taoCan = dyingPlayer.hand.filter(c => c.name === '桃' && canUseAsOriginal(dyingPlayer, c)).length;
                    if (_taoCan === 0 || dyingPlayer.hp + _taoCan < 0) { shenPei(dyingPlayer).then(() => res(true)); }
                    else res(false);
                }
            });
            doShenPei().then(used => {
                if (used && dyingPlayer.hp > 0) { dyingPlayer._dyingInProgress = false; endDyingModal(); refreshUI(); return; }
                continueDying(dyingPlayer);
            });
            return;
        }
        continueDying(dyingPlayer);
    }

    function continueDying(dyingPlayer) {
        if (!dyingPlayer.isAlive) return;
        players.forEach(p => {
            if (p.isAlive && p.id !== dyingPlayer.id && p.identity === dyingPlayer.identity) {
                const taoIndex = p.hand.findIndex(c => c.name === '桃' && canUseAsOriginal(p, c));
                if (taoIndex !== -1 && dyingPlayer.hp <= 0) { const tao = p.hand.splice(taoIndex, 1)[0]; discardPile.push(tao); recordDiscard(p, tao); onMagneticCardLeaveHand(p, tao); onCardLeaveHand(p, tao); dyingPlayer.hp += 1; log(`${p.name} 使用桃救${dyingPlayer.name}，体力回复至${dyingPlayer.hp}`); if (dyingPlayer.hp <= 0) continueDying(dyingPlayer); else { dyingPlayer._dyingInProgress = false; endDyingModal(); refreshUI(); } return; }
            }
        });
        const selfTaoIndex = dyingPlayer.hand.findIndex(c => (c.name === '桃' || c.name === '酒') && canUseAsOriginal(dyingPlayer, c));
        if (selfTaoIndex !== -1 && dyingPlayer.hp <= 0) { const heal = dyingPlayer.hand.splice(selfTaoIndex, 1)[0]; discardPile.push(heal); recordDiscard(dyingPlayer, heal); onMagneticCardLeaveHand(dyingPlayer, heal); onCardLeaveHand(dyingPlayer, heal); dyingPlayer.hp += 1; log(`${dyingPlayer.name} 使用${heal.name}自救，体力回复至${dyingPlayer.hp}`); if (dyingPlayer.hp <= 0) continueDying(dyingPlayer); else { dyingPlayer._dyingInProgress = false; endDyingModal(); refreshUI(); } return; }
        if (dyingPlayer.isHuman && dyingPlayer.hp <= 0) {
            // 【接缝】濒死询问：单机走原弹窗，联机由 io.askOverride 接管
            requestHumanDying(dyingPlayer).then(act => {
                if (act === 'tao' || act === 'jiu') {
                    const wantTao = act === 'tao';
                    const ti = dyingPlayer.hand.findIndex(c => (wantTao ? c.name === '桃' : c.name === '酒') && canUseAsOriginal(dyingPlayer, c));
                    if (ti !== -1) {
                        const heal = dyingPlayer.hand.splice(ti, 1)[0];
                        discardPile.push(heal); recordDiscard(dyingPlayer, heal);
                        onMagneticCardLeaveHand(dyingPlayer, heal); onCardLeaveHand(dyingPlayer, heal);
                        dyingPlayer.hp += 1;
                        log(`你使用${heal.name}，体力回复至${dyingPlayer.hp}`);
                        if (dyingPlayer.hp <= 0) continueDying(dyingPlayer);
                        else { dyingPlayer._dyingInProgress = false; endDyingModal(); refreshUI(); }
                        return;
                    }
                }
                finishDeath(dyingPlayer);
            });
            return;
        }
        // 非人类角色没有濒死弹窗：直接结算死亡（人类走上面的异步询问）
        finishDeath(dyingPlayer);
    }

    function finishDeath(player) {
        // 【技能·沙包】持恒技：死亡时其他角色弃光手牌，自己回到 4 体力
        if (hasSkill(player, 'shabao') && shabaoRevive(player)) {
            player._dyingInProgress = false;
            endDyingModal();
            refreshUI();
            return;
        }
        // 【技能·鹍浴】阵亡时：牌堆或弃牌堆里有火杀/火攻则移出游戏并以1体力复活，并摸触发次数张牌
        if (hasSkill(player, 'kunYu')) {
            let fireCardIndex = deckPile.findIndex(c => c.name === '火杀' || c.name === '火攻');
            let fireFrom = '牌堆';
            if (fireCardIndex === -1) {
                fireCardIndex = discardPile.findIndex(c => c.name === '火杀' || c.name === '火攻');
                fireFrom = '弃牌堆';
            }
            if (fireCardIndex !== -1) {
                const fireCard = (fireFrom === '牌堆' ? deckPile : discardPile).splice(fireCardIndex, 1)[0];
                if (fireFrom === '牌堆') updateDeckCount();
                log(`${player.name} 触发鹍浴，将${fireFrom}中的 ${fireCard.name} 移出游戏`);
                showCardExplodeFx(fireCard, player);
                try { io.emit({ t: 'revive', seat: player.id, card: { suit: fireCard.suit, point: fireCard.point, name: fireCard.name } }); } catch (e) {}
                player.hp = 1; player.maxHp = 1; player.maxHpLock = 1; player.isAlive = true;
                player.kunYuCount = (player.kunYuCount || 0) + 1;
                const drawN = player.kunYuCount;
                for (let i = 0; i < drawN; i++) { const c = drawCard(); if (c) player.hand.push(c); }
                log(`${player.name} 复活，体力回复至1（体力上限锁定为1），摸 ${drawN} 张牌（第 ${drawN} 次触发鹍浴）`);
                showParticles(player, 'fire');
            } else { log(`${player.name} 没有火属性牌，真正死亡`); player.isAlive = false; player.hp = 0; }
        } else { player.isAlive = false; player.hp = 0; log(`${player.name} 阵亡`); }
        // 覆海：有「平定」标记的角色死亡时，郭策增加 X 点体力上限并摸 X 张牌
        if (!player.isAlive && pingDingCountOf(player) > 0) {
            const x = pingDingCountOf(player);
            guoCeOwners().forEach(gc => {
                gc.maxHp = (gc.maxHp || 1) + x;
                for (let i = 0; i < x; i++) { const c = drawCard(); if (c) gc.hand.push(c); }
                log(`覆海：${player.name} 阵亡，${gc.name} 增加 ${x} 点体力上限并摸 ${x} 张牌`);
            });
        }
        player._dyingInProgress = false;
        endDyingModal();
        refreshUI();
        checkGameOver();
    }

    function equipCard(player, card) {
        const st = card.subType;
        let ek = 'weapon';
        if (st === 'armor') ek = 'armor'; else if (st === '+1') ek = 'jia1'; else if (st === '-1') ek = 'jian1';
        const old = player.equipment[ek];
        if (old && old.name === '翠竹剑') cuiZhuOnLeaveEquip(player);
        if (old) { discardPile.push(old); recordDiscard(player, old); if (old.name === '白银狮子') { player.hp = Math.min(player.maxHp, player.hp + 1); log(`${player.name} 失去白银狮子，回复1点体力`); } }
        player.equipment[ek] = card;
        card._owner = player;   // 装备牌的持有者（弃置时动画起点）
        log(`${player.name} 装备了 ${card.name}`);
    }

    // 各武将主动技能的 AI 分发：条件满足时发动一次，返回 true
    function aiGeneralActive(player) {
        if (!player || !player.isAlive || currentPhase !== '出牌阶段') return false;
        const others = aiAliveOthers(player);
        // 武诸葛·智哲（每局一次）
        if (hasSkill(player, 'zhiZhe') && !player.usedZhiZhe && aiZhiZheChoice(player)) { zhiZhe(); return true; }
        // zzk·搏烈（2 点蓄力）
            if (hasSkill(player, 'boLie') && (player.lieCharge || 0) >= 2 && boLieAiSealCandidates(player).length > 0) { boLieSpendTwo(); return true; }
        // 陈中江·极剿
        if (hasSkill(player, 'jiJiao') && !player.jiJiaoUsedThisTurn && player.hand.length > 0 && others.length > 0) { jiJiao(); return true; }
        // 妖沈烬：按专用顺序（绝焰/炎锋/燃烈）
        if (hasSkill(player, 'ranLie')) { if (aiYaoShenjinPlay(player)) return true; }
        // 狸逝冥·夺位
        if (hasSkill(player, 'duoWei') && !player.duoWeiUsedThisTurn && player.hand.length > 0 && others.length > 0) { duoWei(); return true; }
        // 曹秀康·吹锋：第一次投颂前不印牌；投颂后可印牌（含疯狂印牌）
        if (hasSkill(player, 'chuiFeng') && aiCaoCanPrint(player) && player.hand.length > 0 && aiChuiFengAvail(player).length > 0) { chuiFeng(); return true; }
        // 天林梅·格定
        if (hasSkill(player, 'geDing') && !player.geDingUsedThisTurn && player.hand.length > 0) { geDing(); return true; }
        // 令·逍遙
        if (hasSkill(player, 'xiaoYao') && !player.usedXiaoYaoThisTurn && player.hand.length > 0 && others.length > 0) { xiaoYao(); return true; }
        // 戴维·征拜 / 涛进
        if (hasSkill(player, 'zhengBai') && aiDaiweiZhengBai(player)) return true;
        // 还能发动征拜时不开涛进（先把征拜打完，不让重铸打乱手牌）
        const _zbReady = hasSkill(player, 'zhengBai') && aiDaiweiZhengBaiReady(player, player.hand);
        if (hasSkill(player, 'taoJin') && !player.taoJinUsedThisTurn && !_zbReady && aiDaiweiTaoJin(player)) return true;
        return false;
    }

    // 野心家林梅·白莲：AI 把手里的【杀】当【桃】（受伤时）或【无中生有】使用
    function aiBaiLianPlay(player) {
        if (!player || !player.isAlive || currentPhase !== '出牌阶段') return false;
        const canPick = c => SHA_NAMES.includes(c.name) && !c._zhiZheLocked
            && !(player.forbidTypes && player.forbidTypes.indexOf(c.type) !== -1);
        const shaIdx = player.hand.findIndex(canPick);
        if (shaIdx === -1) return false;
        const sha = player.hand.splice(shaIdx, 1)[0];
        discardPile.push(sha);
        if (typeof recordDiscard === 'function') recordDiscard(player, sha);
        onCardLeaveHand(player, sha);
        if (player.hp < player.maxHp) {
            log(`${player.name} 将【${sha.name}】当作【桃】使用`);
            if (mingHongCancel(player, 'heal')) { /* 明洪：回复被取消 */ }
            else if (player.hp < player.maxHp) { jinGuHeal(player); log('回复一点体力'); triggerFengLiao(player, player, 1); }
            onCardUsed(player, true, sha, [player.id]);
            refreshUI();
            return true;
        }
        log(`${player.name} 将【${sha.name}】当作【无中生有】使用`);
        onCardUsed(player, true, sha, [player.id]);
        askWuxie('无中生有', player, player, 'positive').then(negated => {
            if (!negated) {
                jinGuDraw2(player);
                triggerFengLiao(player, player, 1);
            }
            refreshUI();
        });
        return true;
    }
    
    // ===== AI 对决：模拟操作流程（只读界面演示，不影响结算） =====
    let aiDemoBusy = false;
    function aiDemoSleep(ms) { if (fastSimMode) return Promise.resolve(); return new Promise(r => setTimeout(r, ms)); }
    function aiDemoModal(title, bodyHtml) {
        if (fastSimMode) return { innerHTML: '', style: {}, remove() {}, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {} };
        const modal = document.createElement('div');
        modal.className = 'response-modal ai-demo-modal';
        modal.style.pointerEvents = 'none';
        modal.innerHTML = `<h3>${title}</h3>${bodyHtml || ''}`;
        document.body.appendChild(modal);
        return modal;
    }
    function aiDemoHandCardsHtml(cards) {
        return cards.map(c => `<div class="response-card" data-uid="${c.uid}">${c.suit}${c.point} ${c.name}</div>`).join('');
    }
    // 尽瘁：先显示初始牌堆顶，再显示重排后的末尾状态，然后消失
    async function aiDemoJinCui(view, arr) {
        const title = '尽瘁 · 观看并重排牌堆顶';
        const listHtml = list => `<div class="zone-label">牌堆顶 ${list.length} 张（左为最上）</div><div class="response-cards">${list.map(c => `<div class="response-card">${c.suit}${c.point} ${c.name}</div>`).join('')}</div>`;
        const modal = aiDemoModal(title, listHtml(view) + '<p>正在观看牌堆顶…</p>');
        await aiDemoSleep(900);
        modal.innerHTML = `<h3>${title}</h3>${listHtml(arr)}<p>重排完成，按此顺序放回牌堆顶</p>`;
        await aiDemoSleep(900);
        modal.remove();
    }
    // 征拜：数量选择 → 选中牌逐张高亮 → 目标高亮 → 消失
    async function aiDemoZhengBai(cands, pool, uids, target) {
        const cnt = uids.length;
        let nums = '';
        for (let i = 2; i <= pool.length; i++) nums += `<div class="response-card" data-n="${i}">${i}</div>`;
        let modal = aiDemoModal('征拜：选择要弃置的牌数（至少 2 张）', `<p>选择数量（2~${pool.length}）</p><div class="response-cards">${nums}</div>`);
        await aiDemoSleep(500);
        const nEl = modal.querySelector(`[data-n="${cnt}"]`);
        if (nEl) nEl.classList.add('multi-selected');
        await aiDemoSleep(500);
        modal.remove();
        modal = aiDemoModal(`征拜：选择 ${cnt} 张牌弃置`, `<p>请选择 ${cnt} 张牌</p><div class="response-cards">${aiDemoHandCardsHtml(pool)}</div>`);
        await aiDemoSleep(400);
        for (const uid of uids) {
            const el = modal.querySelector(`[data-uid="${uid}"]`);
            if (el) el.classList.add('multi-selected');
            await aiDemoSleep(320);
        }
        await aiDemoSleep(450);
        modal.remove();
        modal = aiDemoModal('征拜：选择【杀】的目标', `<div class="response-cards">${cands.map(p => `<div class="response-card" data-pid="${p.id}">${p.name}</div>`).join('')}</div>`);
        await aiDemoSleep(400);
        const tEl = modal.querySelector(`[data-pid="${target.id}"]`);
        if (tEl) tEl.classList.add('multi-selected');
        await aiDemoSleep(550);
        modal.remove();
    }
    // 涛进：高亮无法使用的牌 → 逐项高亮依次选择
    async function aiDemoTaoJin(unusable, choices) {
        let modal = aiDemoModal(`涛进：重铸 ${unusable.length} 张无法使用的牌（花色数 ${new Set(unusable.map(c => c.suit).filter(Boolean)).size}）`,
            `<div class="response-cards">${unusable.map(c => `<div class="response-card multi-selected">${c.suit}${c.point} ${c.name}</div>`).join('')}</div>`);
        await aiDemoSleep(800);
        modal.remove();
        const labelOf = (ch, k) => {
            const X = k + 1;
            if (ch.id === 1) return `攻击距离+${X}`;
            if (ch.id === 2) return `获得${X}张点数各不相同的牌`;
            if (ch.id === 3) return `令${players[ch.targetSeat] ? players[ch.targetSeat].name : '一名角色'}下回合手牌上限-${X}`;
            if (ch.id === 4) return `令${(ch.targetSeats || []).map(id => players[id] && players[id].name).filter(Boolean).join('、') || '至多' + X + '名角色'}失去1点体力`;
            return '';
        };
        const list = Array.isArray(choices) ? choices : [];
        modal = aiDemoModal('涛进：依次选择包含的花色数项', `<div class="response-cards">${list.map((ch, k) => `<div class="response-card" data-k="${k}">第${k + 1}项：${labelOf(ch, k)}</div>`).join('')}</div>`);
        await aiDemoSleep(400);
        for (let k = 0; k < list.length; k++) {
            const el = modal.querySelector(`[data-k="${k}"]`);
            if (el) el.classList.add('multi-selected');
            await aiDemoSleep(350);
        }
        await aiDemoSleep(400);
        modal.remove();
    }
    // 智哲：展示手牌并高亮被复制的那张
    // 万叶：依次展示双方选择保留的手牌（高亮选中项）
    async function aiDemoKeepCards(title, hand, chosen) {
        const modal = aiDemoModal(title, `<div class="response-cards">${aiDemoHandCardsHtml(hand)}</div>`);
        await aiDemoSleep(400);
        for (const c of (chosen || [])) {
            const el = modal.querySelector(`[data-uid="${c.uid}"]`);
            if (el) el.classList.add('multi-selected');
            await aiDemoSleep(240);
        }
        await aiDemoSleep(500);
        modal.remove();
    }
    async function aiDemoWanYe(xiaoBai, other, xbChosen, otChosen) {
        await aiDemoKeepCards(`万叶：${xiaoBai.name} 选择要保留的手牌（未选中的将被弃置）`, xiaoBai.hand.slice(), xbChosen);
        await aiDemoKeepCards(`万叶：${other.name} 选择要保留的手牌（未选中的将被弃置）`, other.hand.slice(), otChosen);
    }
    async function aiDemoChoice(title, options, chosenLabel) {
        const modal = aiDemoModal(title, `<div class="response-cards">${options.map(o => `<div class="response-card">${o}</div>`).join('')}</div>`);
        await aiDemoSleep(450);
        const chosen = Array.isArray(chosenLabel) ? chosenLabel : (chosenLabel ? [chosenLabel] : []);
        if (chosen.length) {
            const els = modal.querySelectorAll('.response-card');
            for (let i = 0; i < els.length; i++) if (chosen.includes(els[i].textContent)) els[i].classList.add('multi-selected');
        }
        await aiDemoSleep(650);
        modal.remove();
    }
    // 多张高亮（每张可单独标记）
    async function aiDemoTagged(title, entries) {
        const modal = aiDemoModal(title, `<div class="response-cards">${entries.map(e => `<div class="response-card${e.on ? ' multi-selected' : ''}">${e.text}</div>`).join('')}</div>`);
        await aiDemoSleep(450);
        await aiDemoSleep(700);
        modal.remove();
    }
    async function aiDemoChoiceCard(title, cards, chosen) {
        const modal = aiDemoModal(title, `<div class="response-cards">${aiDemoHandCardsHtml(cards)}</div>`);
        await aiDemoSleep(450);
        const el = modal.querySelector(`[data-uid="${chosen.uid}"]`);
        if (el) el.classList.add('multi-selected');
        await aiDemoSleep(600);
        modal.remove();
    }
    function aiDaiweiZhengBai(player) {
        const pool = player.hand.filter(c => !(player.zhengBaiBanPoints || []).includes(c.point));
        if (pool.length < 2) return false;
        // 征拜目标可以是任意其他角色（不要求不同阵营）；优先打敌人
        const cands = players.filter(p => p.isAlive && p.id !== player.id && getDistance(player, p) <= getAttackRange(player));
        if (!cands.length) return false;
        const t = aiBestEnemy(player, p => cands.indexOf(p) >= 0) || cands[0];
        // 优先弃置点数相同的两张（之后被封印同点数）；没有同点数时取价值最低的两张
        const _sorted = pool.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b));
        let _pair = null;
        for (let i = 0; i < _sorted.length && !_pair; i++) {
            for (let j = i + 1; j < _sorted.length; j++) {
                if (_sorted[i].point === _sorted[j].point) { _pair = [_sorted[i], _sorted[j]]; break; }
            }
        }
        const uids = (_pair || _sorted.slice(0, 2)).map(c => c.uid);
        if (gameMode === 'ai') {
            aiDemoBusy = true;
            aiDemoZhengBai(cands, pool, uids, t).catch(() => {}).then(() => {
                aiDemoBusy = false;
                if (player.isAlive && currentPhase === '出牌阶段') daiweiZhengBai(uids, t.id);
            });
            return true;
        }
        const res = daiweiZhengBai(uids, t.id);
        return !!(res && res.ok);
    }
    
    // 「此时能否触发征拜」：手牌中有至少2张非禁点牌，且攻击范围内有其他角色
    // （不检查本回合是否已发动过——这里问的是条件的可行性）
    function aiDaiweiZhengBaiReady(player, hand) {
        const pool = hand.filter(c => !(player.zhengBaiBanPoints || []).includes(c.point));
        if (pool.length < 2) return false;
        return players.some(p => p.isAlive && p.id !== player.id && getDistance(player, p) <= getAttackRange(player));
    }
    
    function aiDaiweiTaoJin(player) {
        const unusable = player.hand.filter(c => daiweiCannotUseNow(c));
        if (!unusable.length) return false;
        const N = [...new Set(unusable.map(c => c.suit).filter(Boolean))].length;
        const eList = players.filter(p => p.isAlive && p.id !== player.id)
            .sort((a, b) => ((aiIsEnemy(player, b) ? 1 : 0) - (aiIsEnemy(player, a) ? 1 : 0)) || (b.hp - a.hp) || (b.hand.length - a.hand.length));
        const choices = [];
        // 评估涛进重铸后的手牌（牌堆顶依次摸 used 张），判断「此时」还能否触发征拜
        const kept = player.hand.filter(c => !unusable.includes(c));
        const simHand = kept.slice();
        for (let k = 0; k < unusable.length; k++) {
            const c = deckPile[deckPile.length - 1 - k];
            if (c) simHand.push(c);
        }
        const canZB = aiDaiweiZhengBaiReady(player, simHand);
        // 选项顺序：1 攻击距离+X，2 摸X张，3 令一名角色下回合手牌上限-X，4 至多X名角色失去1点体力
        // N=1 → [1]；N=2 → [4,1]，若此时触发不了征拜则 [1,2]；
        // N=3 → [4,1,2]；N=4 → [4,3,1,2]
        let orderIds;
        if (N <= 1) orderIds = [1];
        else if (N === 2) orderIds = canZB ? [4, 1] : [1, 2];
        else if (N === 3) orderIds = [4, 1, 2];
        else orderIds = [4, 3, 1, 2];
        for (let k = 0; k < N && k < 4; k++) {
            const id = orderIds[k];
            if (id === 2) choices.push({ id: 2 });
            else if (id === 4) { const X = k + 1; choices.push({ id: 4, targetSeats: eList.slice(0, X).map(p => p.id) }); }
            else if (id === 3) { if (eList.length > 0) choices.push({ id: 3, targetSeat: eList[0].id }); else choices.push({ id: 1 }); }
            else choices.push({ id: 1 });
        }
        if (gameMode === 'ai') {
            aiDemoBusy = true;
            aiDemoTaoJin(unusable, choices).catch(() => {}).then(() => {
                aiDemoBusy = false;
                if (player.isAlive && currentPhase === '出牌阶段') daiweiTaoJin(choices);
            });
            return true;
        }
        const res = daiweiTaoJin(choices);
        return !!(res && res.ok);
    }
    
    // 戴维 AI：还能发动征拜时只允许主动使用【无中生有】和【顺手牵羊】
    function aiDaiweiLimitedPlay(player) {
        const wu = player.hand.findIndex(c => c.name === '无中生有' && canUseAsOriginal(player, c));
        if (wu !== -1) {
            const wz = player.hand.splice(wu, 1)[0];
            discardPile.push(wz); recordDiscard(player, wz);
            log(`${player.name} 使用无中生有`);
            onCardUsed(player, true, wz, [player.id]);
            askWuxie('无中生有', player, player, 'positive').then(negated => {
                if (!negated) {
                    jinGuDraw2(player);
                    triggerFengLiao(player, player, 1);
                }
                refreshUI();
                gameSetTimeout(() => aiPlayPhase(player), 800);
            });
            return;
        }
        // 顺手牵羊：距离 1 以内的其他角色（优先敌人，不要求不同阵营）
        const ssTargets = players.filter(p => p.isAlive && p.id !== player.id && (hasSkill(player, 'jiQiao') || getDistance(player, p) <= 1) && !pingDingBlocksTarget(player, p))
            .sort((a, b) => ((aiIsEnemy(player, b) ? 1 : 0) - (aiIsEnemy(player, a) ? 1 : 0)));
        if (aiSingleTargetTricks(player, ssTargets, 'shun')) return;
        advanceToNextPhase();
    }
    
    // 陈中江 AI：清颂失效前且对手手牌多于自己时，先使用只指定自己的牌（装备/桃/酒/无中/闪电/重铸铁索），最后再指定别人
    function aiChenZhongJiangSelfFirst(player) {
        if (!isGeneral(player, '陈中江')) return false;
        if (player.qingSongDisabled) return false;
        const someoneMoreHand = players.some(p => p.id !== player.id && p.isAlive && p.hand.length > player.hand.length);
        if (!someoneMoreHand) return false;
        // 装备（aiCaoPlayEquip 内会安排下一轮 aiPlayPhase）
        if (aiCaoPlayEquip(player)) return true;
        // 桃
        if (player.hp < player.maxHp) {
            const ti = player.hand.findIndex(c => c.name === '桃' && canUseAsOriginal(player, c));
            if (ti !== -1) {
                const tao = player.hand.splice(ti, 1)[0];
                discardPile.push(tao); recordDiscard(player, tao);
                player.hp = Math.min(player.maxHp, player.hp + 1);
                log(`${player.name} 使用桃回复体力`);
                triggerFengLiao(player, player, 1);
                onCardUsed(player, true, tao, [player.id]);
                refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800);
                return true;
            }
        }
        // 酒
        if (!wineUsedThisTurn || lingXinWineOnly(player)) {
            const hasSha = player.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
            const ji = player.hand.findIndex(c => c.name === '酒' && canUseAsOriginal(player, c));
            if ((hasSha || hasSkill(player, 'hanMo')) && ji !== -1) {
                const jiu = player.hand.splice(ji, 1)[0];
                discardPile.push(jiu); recordDiscard(player, jiu);
                player.wineBuff = true; if (!jiu._lingXinBasic) wineUsedThisTurn = true;
                log(`${player.name} 使用酒，下一张杀伤害+1`);
                triggerFengLiao(player, player, 1);
                if (hasSkill(player, 'hanMo')) { try { hanMoTrigger(player); } catch (e) {} } onCardUsed(player, true, jiu, [player.id]);
                refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800);
                return true;
            }
        }
        // 无中生有
        const wi = player.hand.findIndex(c => c.name === '无中生有' && canUseAsOriginal(player, c));
        if (wi !== -1) {
            const wz = player.hand.splice(wi, 1)[0];
            discardPile.push(wz); recordDiscard(player, wz);
            log(`${player.name} 使用无中生有`);
            onCardUsed(player, true, wz, [player.id]);
            askWuxie('无中生有', player, player, 'positive').then(negated => {
                if (!negated) {
                    jinGuDraw2(player);
                    triggerFengLiao(player, player, 1);
                }
                refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800);
            });
            return true;
        }
        // 闪电
        if (aiCaoPlayLightning(player)) return true;
        // 重铸铁索连环（不指定目标）
        const ic = player.hand.findIndex(c => c.name === '铁索连环' && canUseAsOriginal(player, c));
        if (ic !== -1 && recastCard(player, player.hand[ic])) {
            gameSetTimeout(() => aiPlayPhase(player), 800);
            return true;
        }
        return false;
    }

    // 姜小弟专属 AI（优先于通用 AI）：留桃——桃数 > 当前体力时才吃桃
    function aiJiangXiaoDiPlay(player) {
        if (!player || !player.isAlive || player.hp >= player.maxHp) return false;
        const _taoCount = player.hand.filter(c => c.name === '桃' && canUseAsOriginal(player, c)).length;
        if (_taoCount <= player.hp) return false;
        const ti = player.hand.findIndex(c => c.name === '桃' && canUseAsOriginal(player, c));
        if (ti === -1) return false;
        const tao = player.hand.splice(ti, 1)[0];
        discardPile.push(tao); recordDiscard(player, tao);
        player.hp = Math.min(player.maxHp, player.hp + 1);
        log(`${player.name} 使用桃回复体力`);
        triggerFengLiao(player, player, 1);
        onCardUsed(player, true, tao, [player.id]);
        refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800);
        return true;
    }

    // ===== 孙悟空：闹天 / 铜头 / 金睛 / 金箍 =====
    function swkTaoAsTrickActive(p) { return !!(p && p._naoTianTaoTrickKey && p._naoTianTaoTrickKey === (turnCounter + ':' + currentPhase)); }
    function swkXianNiangActive(p) { return !!(p && p._naoTianXianNiangKey && p._naoTianXianNiangKey === (turnCounter + ':' + currentPhase)); }
    // 孙悟空·金箍：你的牌会像“神杀”那样重复结算，次数 = 已损失体力（至少 1 次）
    // 孙悟空·铜头：受到伤害/失去体力时改为摸一张牌并标记之（返回 true 表示已防止这次体力变化）
    function tongTouPreventLoss(target, label) {
        if (!target || !target.isAlive || !hasSkill(target, 'tongTou')) return false;
        const _ttc = drawCard();
        if (_ttc) { _ttc._tongTouMark = true; target.hand.push(_ttc); }
        log(`铜头：${target.name} ${label || '失去体力'}时改为摸一张牌并标记之`);
        refreshUI();
        return true;
    }
    function jinGuResolutionTimes(p) {
        if (!p || !hasSkill(p, 'jinGu')) return 1;
        return Math.max(1, (p.maxHp || 0) - (p.hp || 0));
    }
    // 无中生有：按金箍次数重复摸牌
    function jinGuHeal(owner) {
        let healed = 0;
        const times = jinGuResolutionTimes(owner);
        for (let i = 0; i < times && owner.hp < owner.maxHp; i++) { owner.hp = Math.min(owner.maxHp, owner.hp + 1); healed++; }
        return healed;
    }
    // 无中生有：按金箍次数重复摸牌
    function jinGuHeal(owner) {
        let healed = 0;
        const times = jinGuResolutionTimes(owner);
        for (let i = 0; i < times && owner.hp < owner.maxHp; i++) { owner.hp = Math.min(owner.maxHp, owner.hp + 1); healed++; }
        return healed;
    }
    // 无中生有：按金箍次数重复摸牌
    function jinGuDraw2(owner) {
        const times = jinGuResolutionTimes(owner);
        for (let i = 0; i < times; i++) {
            const c1 = drawCard(), c2 = drawCard();
            if (c1) owner.hand.push(c1);
            if (c2) owner.hand.push(c2);
        }
    }
    // 金箍：这个结算入口对应的牌名（用于 AI 判断是否值得多次结算）
    function jinGuWrappedName(orig, args) {
        try {
            if (orig.name === 'resolveSha') return (args[2] && args[2].name) || '杀';
            if (orig.name === 'resolveDuel') return '决斗';
            if (orig.name === 'useHuoGong') return (args[2] && args[2].name) || '火攻';
            if (orig.name === 'resolveAreaEffect') return (typeof args[1] === 'string' ? args[1] : ((args[1] && args[1].name) || (args[2] && args[2].name))) || '';
            if (orig.name === 'useWuGu') return '五谷丰登';
            if (orig.name === 'useTaoYuan') return '桃园结义';
            if (orig.name === 'useJieDao') return '借刀杀人';
            if (orig.name === 'pickTargetCard') return '顺手牵羊';
        } catch (e) {}
        return '';
    }
    function aiJinGuWorthMulti(name) {
        return ['无中生有', '顺手牵羊', '过河拆桥', '决斗', '火攻', '南蛮入侵', '万箭齐发', '借刀杀人', '五谷丰登', '桃园结义', '杀', '火杀', '雷杀'].indexOf(name) !== -1;
    }
    // 给结算函数包一层：使用者的牌按金箍二选一
    //   1. 结算 已损失体力 次（至少 1 次）
    //   2. 摸 已损失体力 张牌，此牌正常结算一次
    function jinGuWrapEffect(orig) {
        return function (...args) {
            const user = args[0];
            if (!user || !hasSkill(user, 'jinGu')) return orig.apply(this, args);
            if (user._jinGuDepth > 0) return orig.apply(this, args);
            const lost = Math.max(0, (user.maxHp || 0) - (user.hp || 0));
            if (lost <= 0) return orig.apply(this, args);
            const times = Math.max(1, lost);
            const allAlive = () => args.every(a => {
                if (!a) return true;
                if (Array.isArray(a)) return a.every(x => !x || x.isAlive === undefined || x.isAlive);
                return a.isAlive === undefined || a.isAlive;
            });
            const resetDepth = (v) => { user._jinGuDepth = 0; return v; };
            const resetDepthErr = (e) => { user._jinGuDepth = 0; throw e; };
            const runMulti = () => {
                user._jinGuDepth = 1;
                const once = () => Promise.resolve(orig.apply(this, args));
                let chain = once();
                for (let i = 1; i < times; i++) {
                    chain = chain.then(() => {
                        if (!allAlive()) return undefined;
                        log(`金箍：${user.name} 的牌再次结算（第 ${i + 1}/${times} 次）`);
                        return once();
                    });
                }
                return chain.then(resetDepth, resetDepthErr);
            };
            const runDraw = () => {
                user._jinGuDepth = 1;
                for (let i = 0; i < lost; i++) { const c = drawCard(); if (c) user.hand.push(c); }
                log(`金箍：${user.name} 选择摸 ${lost} 张牌，此牌正常结算一次`);
                refreshUI();
                return Promise.resolve(orig.apply(this, args)).then(resetDepth, resetDepthErr);
            };
            if (user.isHuman) {
                return requestHumanChoice(`金箍：已损失体力 ${lost}，选择如何结算这张牌`, [
                    { label: `1. 结算 ${times} 次`, value: 1 },
                    { label: `2. 摸 ${lost} 张牌（此牌正常结算一次）`, value: 2 }
                ], user).then(v => (v === 1 ? runMulti() : runDraw()));
            }
            return (times > 1 && aiJinGuWorthMulti(jinGuWrappedName(orig, args))) ? runMulti() : runDraw();
        };
    }
    resolveSha = jinGuWrapEffect(resolveSha);
    resolveDuel = jinGuWrapEffect(resolveDuel);
    useHuoGong = jinGuWrapEffect(useHuoGong);
    resolveAreaEffect = jinGuWrapEffect(resolveAreaEffect);
    useWuGu = jinGuWrapEffect(useWuGu);
    useTaoYuan = jinGuWrapEffect(useTaoYuan);
    useJieDao = jinGuWrapEffect(useJieDao);
    pickTargetCard = jinGuWrapEffect(pickTargetCard);
    function naoTianActivate(p) {
        if (!p) return;
        p.naoTianUsed = true; p._naoTianActive = true; p._naoTianUsedOptions = []; p._naoTianPhaseKey = '';
        log(`闹天：${p.name} 发动限定技【闹天】`);
        refreshUI();
    }
    function naoTianEndProcess(p) {
        p._naoTianActive = false;
        ['tongTou', 'jinJing', 'jinGu'].forEach(id => { if (!hasSkill(p, id)) p.skills.push(id); });
        log(`闹天：${p.name} 获得【铜头】【金睛】【金箍】`);
        refreshUI();
    }
    function swkTakeRandomNamed(p, name, count) {
        const cands = [];
        players.forEach(o => { if (o && o.isAlive && o.id !== p.id) o.hand.forEach(c => { if (c && c.name === name) cands.push({ type: 'hand', owner: o, card: c }); }); });
        deckPile.forEach(c => { if (c && c.name === name) cands.push({ type: 'deck', card: c }); });
        shuffleArray(cands);
        const got = [];
        for (let i = 0; i < cands.length && got.length < count; i++) {
            const it = cands[i];
            if (it.type === 'hand') {
                const idx = it.owner.hand.indexOf(it.card);
                if (idx !== -1) { it.owner.hand.splice(idx, 1); onCardLeaveHand(it.owner, it.card); onMagneticCardLeaveHand(it.owner, it.card); p.hand.push(it.card); got.push(it.card); }
            } else {
                const idx = deckPile.indexOf(it.card);
                if (idx !== -1) { deckPile.splice(idx, 1); p.hand.push(it.card); got.push(it.card); }
            }
        }
        return got;
    }
    function naoTianPhaseStep(p) {
        return new Promise(resolve => {
            if (!p || !p.isAlive || !hasSkill(p, 'naoTian') || !p._naoTianActive) { resolve(); return; }
            const allOpts = [1, 2, 3, 4, 5];
            const used = p._naoTianUsedOptions || [];
            const remaining = allOpts.filter(o => used.indexOf(o) === -1);
            if (remaining.length === 0) { naoTianEndProcess(p); resolve(); return; }
            const labels = { 1: '1. 随机从其他角色手牌和牌堆获得X张桃', 2: '2. 随机从其他角色手牌和牌堆获得X张酒', 3: '3. 本阶段内桃视为蟠桃、酒视为仙酿', 4: '4. 受到X点伤害', 5: '5. 弃置X张手牌并翻面' };
            const finish = (opt) => {
                const seq = used.length + 1;
                const X = Math.min(seq, 3);
                p._naoTianUsedOptions = used.concat([opt]);
                if (opt === 1) { const got = swkTakeRandomNamed(p, '桃', X + 1); log(`闹天（${seq}，X=${X}）：${p.name} 获得了 ${got.length} 张【桃】（X+1）`); }
                else if (opt === 2) { const got = swkTakeRandomNamed(p, '酒', X + 1); log(`闹天（${seq}，X=${X}）：${p.name} 获得了 ${got.length} 张【酒】（X+1）`); }
                else if (opt === 3) { p._naoTianTaoTrickKey = turnCounter + ':' + currentPhase; p._naoTianXianNiangKey = turnCounter + ':' + currentPhase; log(`闹天（${seq}，X=${X}）：本阶段内 ${p.name} 的【桃】视为【蟠桃】，【酒】视为【仙酿】`); }
                else if (opt === 4) { log(`闹天（${seq}，X=${X}）：${p.name} 受到 ${X} 点伤害`); if (p.isAlive) doDamage(p, X, 'normal', null, true); }
                else if (opt === 5) {
                    const doFlipAndEnd = () => {
                        if (p.isAlive) flipPlayer(p, '闹天');
                        if (p._naoTianUsedOptions.length >= 5) naoTianEndProcess(p);
                        refreshUI(); resolve();
                    };
                    const cnt = Math.min(X, p.hand.length);
                    if (cnt <= 0) { doFlipAndEnd(); return; }
                    if (p.isHuman) {
                        requestHumanMultiSelect(p, p.hand.slice(), cnt, `闹天：弃置 ${cnt} 张手牌`, false, 0).then(sel => {
                            (sel || []).forEach(c => { const i = p.hand.indexOf(c); if (i !== -1) { p.hand.splice(i, 1); discardPile.push(c); recordDiscard(p, c); onCardLeaveHand(p, c); onMagneticCardLeaveHand(p, c); } });
                            log(`闹天（${seq}，X=${X}）：${p.name} 弃置了 ${cnt} 张手牌并翻面`);
                            doFlipAndEnd();
                        });
                    } else {
                        const lower = p.hand.slice().sort((a, b) => aiCardValue(a) - aiCardValue(b)).slice(0, cnt);
                        lower.forEach(c => { const i = p.hand.indexOf(c); if (i !== -1) { p.hand.splice(i, 1); discardPile.push(c); recordDiscard(p, c); onCardLeaveHand(p, c); onMagneticCardLeaveHand(p, c); } });
                        log(`闹天（${seq}，X=${X}）：${p.name} 弃置了 ${cnt} 张手牌并翻面`);
                        doFlipAndEnd();
                    }
                    return;
                }
                if (p._naoTianUsedOptions.length >= 5) naoTianEndProcess(p);
                refreshUI(); resolve();
            };
            if (p.isHuman) {
                requestHumanChoice(`闹天：选择本阶段要执行的一项（已用 ${used.join('、') || '无'}）`, remaining.map(o => ({ label: labels[o], value: o })), p).then(v => finish(remaining.indexOf(v) !== -1 ? v : remaining[0]));
            } else {
                const pick = remaining[0];
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoice('闹天：选择本阶段要执行的一项', remaining.map(o => labels[o]), labels[pick]).catch(() => {}).then(() => { aiDemoBusy = false; finish(pick); });
                } else finish(pick);
            }
        });
    }
    function tongTouEndPlay(p, opts) {
        const forceEnd = !!(opts && opts.forceLoss);
        const marked = p.hand.filter(c => c && c._tongTouMark);
        if (!marked.length) return;
        const n = marked.length;
        marked.forEach(c => { c._tongTouMark = false; });
        // 重铸所有带标记的牌：每张都弃置并摸一张（合计摸等量张牌），不再失去体力
        marked.forEach(c => { if (p.hand.indexOf(c) !== -1) recastCard(p, c, true); });
        log(`铜头：${forceEnd ? '回合强制结束' : '出牌阶段结束'}，${p.name} 重铸了 ${n} 张带标记的手牌并摸了 ${n} 张牌`);
        refreshUI();
    }
    function jinJingFieldCards() {
        const out = [];
        players.forEach(p => {
            if (!p) return;
            p.hand.forEach(c => { if (c && c._jinJingShown) out.push({ p, kind: 'hand', card: c }); });
            getAllEquipCards(p).forEach(e => { if (e && e.card && e.card._jinJingShown) out.push({ p, kind: 'equip', card: e.card, slot: e.slot }); });
            p.judgeArea.forEach(c => { if (c && c._jinJingShown) out.push({ p, kind: 'judge', card: c }); });
        });
        return out;
    }
    function jinJingDiscardShown() {
        let n = 0;
        jinJingFieldCards().forEach(it => {
            const p = it.p;
            if (it.kind === 'hand') { const i = p.hand.indexOf(it.card); if (i !== -1) { p.hand.splice(i, 1); discardPile.push(it.card); recordDiscard(p, it.card); onCardLeaveHand(p, it.card); onMagneticCardLeaveHand(p, it.card); n++; } }
            else if (it.kind === 'equip') { if (p.equipment[it.slot] === it.card) { const _old = removeEquip(p, it.slot); if (_old) { discardPile.push(_old); n++; } else if (p.equipment[it.slot] === it.card) { p.equipment[it.slot] = null; discardPile.push(it.card); n++; } } }
            else if (it.kind === 'judge') { const i = p.judgeArea.indexOf(it.card); if (i !== -1) { p.judgeArea.splice(i, 1); discardPile.push(it.card); n++; } }
        });
        return n;
    }
    function jinJingOnTargeted(target, user) {
        return new Promise(resolve => {
            if (!user || user.id === target.id || !user.hand || user.hand.length === 0) { resolve(); return; }
            const reveal = (idx) => {
                let card = (idx >= 0 && idx < user.hand.length) ? user.hand[idx] : null;
                if (!card) card = user.hand.find(c => !c._jinJingShown) || user.hand[0];
                if (!card) { resolve(); return; }
                card._jinJingShown = true;
                log(`金睛：${target.name} 观看 ${user.name} 的手牌并展示 ${card.suit}${card.point} ${card.name}`);
                refreshUI(); resolve();
            };
            if (target.isHuman) {
                const options = user.hand.map((c, i) => ({ label: `${c.suit}${c.point} ${c.name}${c._jinJingShown ? '（已展示）' : ''}`, value: i }));
                requestHumanChoice(`金睛：观看 ${user.name} 的手牌，选择展示一张`, options, target).then(v => reveal(typeof v === 'number' ? v : -1));
            } else {
                let idx = user.hand.findIndex(c => !c._jinJingShown);
                if (idx === -1) idx = Math.floor(io.rng() * user.hand.length);
                const card0 = user.hand[idx];
                if (card0 && gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoiceCard(`金睛：${target.name} 观看 ${user.name} 的手牌并展示一张`, user.hand.slice(), card0).catch(() => {}).then(() => { aiDemoBusy = false; reveal(idx); });
                } else reveal(idx);
            }
        });
    }
    function aiSunWuKongPlay(player, enemies) {
        if (aiCommonPlay(player)) return;
        if (aiSingleTargetTricks(player, enemies)) return;
        if (aiCaoShaPlay(player, enemies)) return;
        if (aiCaoPlayEquip(player)) return;
        advanceToNextPhase();
    }

    function aiPlayPhase(player) {
        if (!gameStarted) return;
        if (players[currentPlayerIndex] !== player) return;
        if (aiDemoBusy) { gameSetTimeout(() => aiPlayPhase(player), 250); return; }
        if (!player.isAlive) { advanceToNextPhase(); return; }
        if (animationLock) { gameSetTimeout(() => aiPlayPhase(player), 150); return; }
        animationLock = true;
        gameSetTimeout(() => {
            animationLock = false;
            if (!gameStarted) return;
            if (players[currentPlayerIndex] !== player) return;
            if (pauseCount > 0) { gameSetTimeout(() => aiPlayPhase(player), 250); return; }
            // sp神关羽 AI：出牌阶段必留一张牌（留给封天弃置）
            if (!player.isHuman && hasSkill(player, 'fengTian') && currentPhase === '出牌阶段' && player.hand.length <= 1) {
                advanceToNextPhase();
                return;
            }
            // 姜小弟的 AI：星魂优先于用牌，出牌阶段先发动星魂
            if (!player.isHuman && hasSkill(player, 'xingHun') && !xinghunUsedThisTurn && currentPhase === '出牌阶段') {
                aiUseXingHun(player).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); });
                return;
            }
            // 姜小弟专属 AI 优先于通用 AI：留桃（桃数 > 体力时才吃桃）
            if (!player.isHuman && hasSkill(player, 'xingHun') && currentPhase === '出牌阶段' && aiJiangXiaoDiPlay(player)) return;
            // SR华雄 AI：出牌阶段优先发动耀武（体力值大于已发动次数时）
            if (!player.isHuman && currentPhase === '出牌阶段' && hasSkill(player, 'yaoWu')
                && yaoWuCanUse(player) && (player.yaoWuUsedThisTurn || 0) < player.hp) {
                yaoWuUse(player).then(ok => {
                    if (ok) player.yaoWuUsedThisTurn = (player.yaoWuUsedThisTurn || 0) + 1;
                    gameSetTimeout(() => aiPlayPhase(player), 800);
                });
                return;
            }
            // 郭策的 AI：出牌阶段先发动英霸/慧识/辉逝
            if (!player.isHuman && currentPhase === '出牌阶段'
                && (hasSkill(player, 'yingBa') || hasSkill(player, 'huiShi') || hasSkill(player, 'huiShi2') || hasSkill(player, 'zuoXing'))
                && aiGuoCePlay(player)) {
                gameSetTimeout(() => aiPlayPhase(player), 800);
                return;
            }
            // 曹秀康 AI：投颂记录上一张牌后，优先打类别不同的牌来触发投颂
            if (!player.isHuman && currentPhase === '出牌阶段' && hasSkill(player, 'chuiFeng')
                && aiCaoOrderedPlay(player, players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p)))) return;
            // 陈中江 AI：清颂失效前且对手手牌比自己多时，先对自己用牌（装备等），最后再指定别人
            if (!player.isHuman && currentPhase === '出牌阶段' && aiChenZhongJiangSelfFirst(player)) return;
            // 野心家林梅 AI：杀只能当无中生有/桃，先把这些牌用掉
            if (!player.isHuman && currentPhase === '出牌阶段' && hasSkill(player, 'baiLian') && aiBaiLianPlay(player)) { gameSetTimeout(() => aiPlayPhase(player), 800); return; }
            // 孙悟空 AI：闹天发动后不上装备，优先使用高质量牌
            if (!player.isHuman && currentPhase === '出牌阶段' && hasSkill(player, 'naoTian') && player.naoTianUsed) {
                const swkEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                aiSunWuKongPlay(player, swkEnemies);
                return;
            }
            if (!player.isHuman && currentPhase === '出牌阶段' && aiGeneralActive(player)) { gameSetTimeout(() => aiPlayPhase(player), 900); return; }
            // 戴维 AI：还能发动征拜时，不主动使用顺手牵羊/无中生有以外的牌
            if (!player.isHuman && currentPhase === '出牌阶段' && hasSkill(player, 'zhengBai') && aiDaiweiZhengBaiReady(player, player.hand)) {
                aiDaiweiLimitedPlay(player);
                return;
            }
            // 异沈烬 AI：出牌阶段优先用【杀】
            if (!player.isHuman && currentPhase === '出牌阶段' && isGeneral(player, '异沈烬')) {
                const sjEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                if (aiShenJinShaPlay(player, sjEnemies)) return;
            }
            // 神庞统的 AI：按凤燎形态决定出牌优先级（见 aiLuanFengPlay）
            if (isGeneral(player, '鸾凤')) {
                const lfEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                aiLuanFengPlay(player, lfEnemies);
                return;
            }
            // 威董卓 AI：同时有装备和锦囊时先装备（下一张用锦囊触发据陲连招）
            if (!player.isHuman && hasSkill(player, 'guangYong') && hasSkill(player, 'juChui')) {
                if (player.lastUsedType === 'equip') {
                    // 装备牌之后必须紧接锦囊牌（不能被桃/酒等基本牌打断），否则据陲连招不会触发
                    if (aiCommonPlay(player, 'trick')) return;
                    const weiEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                    if (aiSingleTargetTricks(player, weiEnemies)) return;
                    if (aiCaoPlayLightning(player)) return;
                } else {
                    const weiEqIdx = player.hand.findIndex(c => c.type === 'equip' && canUseAsOriginal(player, c));
                    const weiHasTrick = player.hand.some(c => c.type === 'trick' && canUseAsOriginal(player, c));
                    if (weiEqIdx !== -1 && weiHasTrick) {
                        const weiEq = player.hand.splice(weiEqIdx, 1)[0];
                        equipCard(player, weiEq); onCardUsed(player, true, weiEq, [player.id]); refreshUI();
                        gameSetTimeout(() => aiPlayPhase(player), 800); return;
                    }
                }
            }
            // 乐白易川 AI：放在通用用牌之前，按“先指定别人、后指定自己”的顺序触发奂舞
            if (isGeneral(player, '乐白易川')) {
                const lbEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                aiLeBaiPlay(player, lbEnemies);
                return;
            }
            // 409 AI：装备 / 锦囊 / 基本（无装备时）交替使用（按上回合用过的牌类别）
            if (!player.isHuman && hasSkill(player, 'quanKong') && currentPhase === '出牌阶段') {
                const _409Enemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                if (_409Enemies.length > 0) {
                    if (deckPile.length + discardPile.length < 10) {
                        // 牌堆 + 弃牌堆不足 10 张：409 不再过牌/循环，转为纯进攻（杀/酒/决斗/南蛮/万箭/火攻）
                        if (ai409PlayAttack(player, _409Enemies)) return;
                        advanceToNextPhase();
                        return;
                    }
                    if (ai409Play(player, _409Enemies)) return;
                }
            }
            if (aiCommonPlay(player)) return;
            const enemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
            if (isGeneral(player, '乐白易川')) { aiLeBaiPlay(player, enemies); }
            else { aiBaiBanPlay(player, enemies); }
        }, 500);
    }

    // ===== 409 AI：装备/锦囊/基本交替使用 =====
    function ai409PickType(player, enemies) {
        const _usable = (t) => player.hand.some(c => c.type === t && canUseAsOriginal(player, c));
        const _count = (t) => player.hand.filter(c => c.type === t && canUseAsOriginal(player, c)).length;
        const eq = _usable('equip'), tr = _usable('trick'), ba = _usable('basic');
        const last = player.lastUsedType;
        if (eq && tr) {
            if (last === 'equip') return 'trick';
            if (last === 'trick') return 'equip';
            // 有锦囊有装备：优先用数量少的类别
            return _count('equip') <= _count('trick') ? 'equip' : 'trick';
        }
        if (tr && ba) {
            // 有基本有锦囊：先用锦囊；之后与基本交替
            if (last === 'basic') return 'trick';
            if (last === 'trick') return 'basic';
            return 'trick';
        }
        if (eq && ba) {
            // 只有装备和基本：出牌阶段开始时先用装备；之后交替
            if (last === 'equip') return 'basic';
            if (last === 'basic') return 'equip';
            return 'equip';
        }
        if (tr) return 'trick';
        if (eq) return 'equip';
        if (ba) return 'basic';
        return null;
    }
    function ai409Play(player, enemies) {
        if (!enemies || enemies.length === 0) return false;
        const type = ai409PickType(player, enemies);
        if (!type) return false;
        if (type === 'equip') return aiCaoPlayEquip(player);
        if (type === 'trick') {
            if (aiSingleTargetTricks(player, enemies, 'dismantle')) return true;
            if (aiSingleTargetTricks(player, enemies, 'other')) return true;
            if (aiCommonPlay(player, 'trick')) return true;
            return false;
        }
        if (type === 'basic') {
            if (aiCommonPlay(player, 'basic')) return true;
            if (aiCaoShaPlay(player, enemies)) return true;
            return false;
        }
        return false;
    }
    // 409 纯进攻：只出能造成伤害/增伤的牌（酒、决斗、南蛮、万箭、杀、火攻），不装备不过牌不重铸
    function ai409PlayAttack(player, enemies) {
        if (!enemies || enemies.length === 0) return false;
        if (aiCommonPlay(player, 'attack')) return true;
        if (aiCaoShaPlay(player, enemies)) return true;
        if (aiSingleTargetTricks(player, enemies, 'huogong')) return true;
        return false;
    }

    // ===== 妖沈烬 AI =====
    function aiYaoShenjinPlay(player) {
        if (!player || !player.isAlive || currentPhase !== '出牌阶段') return false;
        if (player._yaoPlanTurn !== turnCounter) {
            player._yaoPlanTurn = turnCounter;
            const enemies = players.filter(p => p.isAlive && aiIsEnemy(player, p));
            const target = enemies.slice().sort((a, b) => (a.hp - b.hp) || (aiThreatOf(b) - aiThreatOf(a)))[0] || null;
            let plan;
            if (player.hp < 2) plan = ['ranLie', 'yanFeng'];
            else if (target && target.hp > 2) plan = ['jueYan', 'ranLie', 'yanFeng'];
            else plan = ['yanFeng', 'jueYan', 'ranLie'];
            player._yaoPlan = plan;
            player._yaoPlanTarget = target;
            player._yaoBranch = (target && target.hp > 2) ? 'a' : 'b';
        }
        const plan = player._yaoPlan || [];
        const used = s => (s === 'jueYan' && player.usedJueYan) || (s === 'ranLie' && player.usedRanLie) || (s === 'yanFeng' && player.usedYanFeng);
        while (plan.length && used(plan[0])) plan.shift();
        if (plan.length === 0) return false;
        const step = plan[0];
        const pref = player._yaoPlanTarget;
        if (step === 'jueYan') {
            // 自己体力小于 2 时不开绝焰
            if (player.hp < 2) { plan.shift(); return false; }
            if (player._yaoBranch === 'a') { player._yaoJueYanTarget = pref; player._yaoJueYanOpt = 2; }
            else { player._yaoJueYanTarget = player; player._yaoJueYanOpt = 1; }
            if (!player._yaoJueYanTarget) { plan.shift(); return false; }
            jueYan();
            return true;
        }
        if (step === 'ranLie') {
            const cands = players.filter(p => p.isAlive && p.hand.length >= 3);
            if (cands.length === 0) { plan.shift(); return false; }
            const t = (pref && cands.indexOf(pref) >= 0) ? pref : (cands.find(p => p.id !== player.id && aiIsEnemy(player, p)) || cands[0]);
            player._yaoRanLieTarget = t;
            ranLie();
            return true;
        }
        if (step === 'yanFeng') {
            if (!players.some(p => p.isAlive && p.id !== player.id)) { plan.shift(); return false; }
            player._yaoYanFengName = '决斗';
            player._yaoYanFengMode = player._yaoBranch;
            yanFeng();
            return true;
        }
        return false;
    }

    // ===== 曹秀康 AI =====
    function aiChuiFengSpam(player) {
        if (player.touSongState === '今') return true;
        const lastT = player.touSongLastType;
        if (lastT && !player.hand.some(c => c.type !== lastT)) return true;
        return false;
    }
    function aiChuiFengAvail(player) {
        const used = player.chuiFengUsed || {};
        const avail = CHUIFENG_TRICKS.filter(n => !used[n]);
        if (aiChuiFengSpam(player)) {
            const bad = ['铁索连环', '借刀杀人', '酒', '火攻', '桃园结义', '过河拆桥'];
            return avail.filter(n => bad.indexOf(n) === -1);
        }
        return avail;
    }
    function aiCaoCanPrint(player) {
        if ((player.touSongCount || 0) > 0) return true;
        return aiChuiFengSpam(player);
    }
    // sp神关羽 AI：出牌阶段手里只有一张能用的【杀】时不出杀（留着给封天弃置）
    function aiSpGuanYuHoldOnlySha(player) {
        if (!hasSkill(player, 'fengTian')) return false;
        const shas = player.hand.filter(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
        return shas.length === 1;
    }
    function aiCaoShaPlay(player, enemies) {
        if (aiSpGuanYuHoldOnlySha(player)) return false;
        if (!enemies || enemies.length === 0) return false;
        if (shaUsedThisTurn && !hasWeapon(player, '诸葛连弩') && !lingXinShaOnly(player)) return false;
        let nearestEnemy = null; let minDist = Infinity;
        enemies.forEach(e => { const d = getDistance(player, e); if (d < minDist && d <= getAttackRange(player)) { minDist = d; nearestEnemy = e; } });
        const si = aiPickShaIndex(player);
        if (si === -1 || !nearestEnemy) return false;
        const sha = player.hand.splice(si, 1)[0];
        discardPile.push(sha); recordDiscard(player, sha); if (!sha._lingXinBasic) shaUsedThisTurn = true;
        let isFire = false; if (sha.name === '杀' && hasWeapon(player, '朱雀羽扇')) isFire = true;
        triggerFengLiao(player, nearestEnemy, 1);
        onCardUsed(player, false, sha, [nearestEnemy.id]);
        resolveSha(player, nearestEnemy, sha, false, isFire).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); });
        return true;
    }
    function aiCaoPlayEquip(player) {
        const ei = hasSkill(player, 'xingHun') ? -1 : player.hand.findIndex(c => c.type === 'equip' && canUseAsOriginal(player, c));
        if (ei === -1) return false;
        const eq = player.hand.splice(ei, 1)[0];
        equipCard(player, eq); onCardUsed(player, true, eq, [player.id]); refreshUI();
        gameSetTimeout(() => aiPlayPhase(player), 800);
        return true;
    }
    function aiCaoPlayLightning(player) {
        const sdIndex = player.hand.findIndex(c => c.name === '闪电' && canUseAsOriginal(player, c));
        if (sdIndex === -1 || judgeHasCard(player, '闪电')) return false;
        const card = player.hand.splice(sdIndex, 1)[0];
        keepFuForJudge(card); player.judgeArea.push(card); log(`${player.name} 对自己使用闪电`);
        onCardUsed(player, true, card, [player.id]); refreshUI();
        gameSetTimeout(() => aiPlayPhase(player), 800);
        return true;
    }
    // 曹秀康 AI：投颂记录上一张牌后，优先打类别不同的牌来触发投颂
    function aiCaoOrderedPlay(player, enemies) {
        const lastT = player.touSongLastType;
        if (!lastT) return false;
        const order = lastT === 'basic' ? ['trick', 'equip'] : lastT === 'trick' ? ['basic', 'equip'] : ['basic', 'trick'];
        for (const w of order) {
            if (w === 'basic') {
                if (aiCommonPlay(player, 'basic')) return true;
                if (aiCaoShaPlay(player, enemies)) return true;
            } else if (w === 'trick') {
                if (aiSingleTargetTricks(player, enemies)) return true;
                if (aiCommonPlay(player, 'trick')) return true;
                if (aiCaoPlayLightning(player)) return true;
            } else if (w === 'equip') {
                if (aiCaoPlayEquip(player)) return true;
            }
        }
        return false;
    }

    // ===== 乐白易川 AI：尽量按“先指定别人、后指定自己”的牌序触发奂舞 =====
    function aiLeBaiNextKind(player) {
        const rec = player.huanwuRecent || [];
        if (rec.length >= 1) {
            const t1 = rec[rec.length - 1];   // 看最近一张牌的目标
            if (t1.some(id => id !== player.id)) return 'self';
            return 'other';
        }
        return 'other';
    }
    // 乐白易川 AI：重铸铁索连环（重铸磁牌会触发狂磁）
    function aiLeBaiRecastIron(player) {
        const ci = player.hand.findIndex(c => c.name === '铁索连环');
        if (ci === -1) return false;
        const card = player.hand[ci];
        if (!isRecastable(player, card)) return false;
        recastCard(player, card);
        gameSetTimeout(() => aiPlayPhase(player), 600);
        return true;
    }
    // 乐白易川 AI：为了触发奂舞，使用铁索连环指定目标（可以是别人或自己）
    function aiLeBaiUseIronChainToTarget(player, target) {
        const ci = player.hand.findIndex(c => c.name === '铁索连环' && canUseAsOriginal(player, c));
        if (ci === -1 || !target || !target.isAlive) return false;
        const card = player.hand.splice(ci, 1)[0];
        discardPile.push(card); recordDiscard(player, card); onCardLeaveHand(player, card);
        log(`${player.name} 对 ${target.name} 使用铁索连环（为了触发奂舞）`);
        onCardUsed(player, target.id === player.id, card, [target.id]);
        showProjectile(player, target, '铁索连环');
        askWuxie('铁索连环', target, player, 'neutral').then(negated => {
            if (!negated) useIronChain(player, [target]);
            refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800);
        });
        return true;
    }
    // 乐白易川 AI：为了触发奂舞，对目标使用火攻（目标是 AI 自己时不弃牌、只触发）
    function aiLeBaiFireAttackToTarget(player, target) {
        const ci = player.hand.findIndex(c => c.name === '火攻' && canUseAsOriginal(player, c));
        if (ci === -1 || !target || !target.isAlive) return false;
        const card = player.hand.splice(ci, 1)[0];
        discardPile.push(card); recordDiscard(player, card); onCardLeaveHand(player, card);
        log(`${player.name} 对 ${target.name} 使用火攻（为了触发奂舞）`);
        showProjectile(player, target, '火攻');
        onCardUsed(player, target.id === player.id, card, [target.id]);
        useHuoGong(player, target).then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); });
        return true;
    }
    function aiLeBaiOther(player, enemies) {
        if (!enemies || enemies.length === 0) return false;
        // 为了触发奂舞：优先对别人用铁索连环/火攻（先指定别人）
        const _lbIron = player.hand.find(c => c.name === '铁索连环' && canUseAsOriginal(player, c));
        if (_lbIron) {
            const _lbIronT = enemies.find(e => !chainedPlayers.has(e.id)) || enemies[0];
            if (_lbIronT && aiLeBaiUseIronChainToTarget(player, _lbIronT)) return true;
        }
        const _lbHuo = player.hand.find(c => c.name === '火攻' && canUseAsOriginal(player, c));
        const _lbHuoT = enemies.find(e => e.hand.length > 0);
        if (_lbHuo && _lbHuoT && aiLeBaiFireAttackToTarget(player, _lbHuoT)) return true;
        if (aiSingleTargetTricks(player, enemies, 'dismantle')) return true;
        if (aiCaoShaPlay(player, enemies)) return true;
        if (aiSingleTargetTricks(player, enemies, 'other')) return true;
        for (const nm of ['南蛮入侵', '万箭齐发']) {
            const k = player.hand.findIndex(c => c.name === nm && canUseAsOriginal(player, c));
            if (k === -1) continue;
            const card = player.hand.splice(k, 1)[0]; discardPile.push(card); recordDiscard(player, card);
            log(`${player.name} 使用${nm}`);
            onCardUsed(player, false, card, players.filter(p => p.id !== player.id && p.isAlive).map(p => p.id));
            if (players.filter(p => p.id !== player.id && p.isAlive).length === 1) { const only = players.filter(p => p.id !== player.id && p.isAlive)[0]; triggerFengLiao(player, only, 1); }
            resolveAreaEffect(player, nm).then(() => { gameSetTimeout(() => aiPlayPhase(player), 1000); });
            return true;
        }
        return false;
    }
    function aiLeBaiSelf(player, enemies) {
        if (player.hp < player.maxHp) {
            const ti = player.hand.findIndex(c => c.name === '桃' && canUseAsOriginal(player, c));
            if (ti !== -1) { const tao = player.hand.splice(ti, 1)[0]; discardPile.push(tao); recordDiscard(player, tao); jinGuHeal(player); log(`${player.name} 使用桃回复体力`); triggerFengLiao(player, player, 1); onCardUsed(player, true, tao, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; }
        }
        if (!wineUsedThisTurn || lingXinWineOnly(player)) {
            const hasSha = player.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
            if (hasSha || hasSkill(player, 'hanMo')) { const ji = player.hand.findIndex(c => c.name === '酒' && canUseAsOriginal(player, c)); if (ji !== -1) { const jiu = player.hand.splice(ji, 1)[0]; discardPile.push(jiu); recordDiscard(player, jiu); player.wineBuff = true; if (!jiu._lingXinBasic) wineUsedThisTurn = true; log(`${player.name} 使用酒，下一张杀伤害+1`); triggerFengLiao(player, player, 1); if (hasSkill(player, 'hanMo')) { try { hanMoTrigger(player); } catch (e) {} } onCardUsed(player, true, jiu, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; } }
        }
        const wi = player.hand.findIndex(c => c.name === '无中生有' && canUseAsOriginal(player, c));
        if (wi !== -1) { const wz = player.hand.splice(wi, 1)[0]; discardPile.push(wz); recordDiscard(player, wz); log(`${player.name} 使用无中生有`); onCardUsed(player, true, wz, [player.id]); askWuxie('无中生有', player, player, 'positive').then(negated => { if (!negated) { jinGuDraw2(player); triggerFengLiao(player, player, 1); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        const wgIdx = player.hand.findIndex(c => c.name === '五谷丰登' && canUseAsOriginal(player, c));
        if (wgIdx !== -1) { const wg = player.hand.splice(wgIdx, 1)[0]; discardPile.push(wg); recordDiscard(player, wg); onCardUsed(player, true, wg, players.filter(p => p.isAlive).map(p => p.id)); useWuGu(player).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        if (player.hp < player.maxHp) {
            const tyIdx = player.hand.findIndex(c => c.name === '桃园结义' && canUseAsOriginal(player, c));
            if (tyIdx !== -1) { const ty = player.hand.splice(tyIdx, 1)[0]; discardPile.push(ty); recordDiscard(player, ty); log(`${player.name} 使用桃园结义`); onCardUsed(player, true, ty, players.filter(p => p.isAlive).map(p => p.id)); useTaoYuan(player).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        }
        if (aiCaoPlayEquip(player)) return true;
        if (aiCaoPlayLightning(player)) return true;
        // 为了触发奂舞：对自己使用铁索连环/火攻（火攻只触发，不弃牌打伤害）
        if (aiLeBaiUseIronChainToTarget(player, player)) return true;
        if (aiLeBaiFireAttackToTarget(player, player)) return true;
        return false;
    }
    // 乐白易川 AI：粗略判断一张手牌当前是否“能用”（用于“只剩一张牌无法触发奂舞就过”的决策）
    function aiLeBaiUsableNow(player, card, enemies) {
        if (!card || !canUseAsOriginal(player, card)) return false;
        const nm = card.name;
        if (nm === '闪' || nm === '无懈可击') return false;
        if (card.type === 'equip') return true;
        if (nm === '桃') return player.hp < player.maxHp;
        if (nm === '酒') return !wineUsedThisTurn || lingXinWineOnly(player);
        if (nm === '桃园结义') return player.hp < player.maxHp;
        if (nm === '闪电') return !judgeHasCard(player, '闪电');
        if (SHA_NAMES.includes(nm)) return (!shaUsedThisTurn || hasWeapon(player, '诸葛连弩') || lingXinShaOnly(player)) && enemies.some(e => getDistance(player, e) <= getAttackRange(player));
        if (['无中生有', '五谷丰登', '南蛮入侵', '万箭齐发', '铁索连环'].includes(nm)) return true;
        if (['决斗', '过河拆桥', '顺手牵羊', '火攻', '借刀杀人', '乐不思蜀', '兵粮寸断'].includes(nm)) return enemies.length > 0;
        return false;
    }
    // 乐白易川 AI：这张牌此刻打出去能否立即完成“先指定别人 → 再指定自己”的奂舞配对
    function aiLeBaiCardTriggersHuanwu(player, card) {
        if (huanwuLock) return false;
        // 铁索连环/火攻既可以用来"先指定别人"，也可以用来"后指定自己"，总能配合出奂舞
        if (card.name === '铁索连环' || card.name === '火攻') return true;
        const rec = player.huanwuRecent || [];
        if (rec.length === 0) return false;
        const firstHasOther = rec[rec.length - 1].some(id => id !== player.id);
        if (!firstHasOther) return false;
        if (card.type === 'equip') return true;
        return ['桃', '酒', '无中生有', '五谷丰登', '桃园结义', '闪电'].includes(card.name);
    }

    // 乐白易川 AI：手里的铁索连环能否用来配合触发奂舞（作为先指定别人、或后指定自己的那一张）
    function aiLeBaiIronCanTriggerHuanwu(player, enemies) {
        if (huanwuLock) return false;
        const iron = player.hand.find(c => c.name === '铁索连环' && canUseAsOriginal(player, c));
        if (!iron) return false;
        // 上一张已指定别人 → 用铁索指定自己，直接完成“先别人后自己”的配对
        if (aiLeBaiNextKind(player) === 'self') return true;
        // 铁索指定敌人后，还需要一张能指定自己的牌才能配成奂舞
        if (!enemies || enemies.length === 0) return false;
        return player.hand.some(c => {
            if (c === iron) return false;
            if (!canUseAsOriginal(player, c)) return false;
            if (c.type === 'equip') return true;
            const nm = c.name;
            if (nm === '桃' || nm === '桃园结义') return player.hp < player.maxHp;
            if (nm === '酒') return !wineUsedThisTurn || lingXinWineOnly(player);
            return ['无中生有', '五谷丰登', '闪电', '火攻'].includes(nm);
        });
    }

    function aiLeBaiPlay(player, enemies) {
        if (!player || !player.isAlive) return;
        // 铁索能配合触发奂舞时保留（先用铁索/装备配出奂舞）；否则重铸摸牌 + 磁牌触发狂磁
        if (!aiLeBaiIronCanTriggerHuanwu(player, enemies) && aiLeBaiRecastIron(player)) return;
        // 只剩一张能用的牌，且它明确无法触发奂舞（也不能过牌找新牌）→ 直接弃牌过
        const usableCards = player.hand.filter(c => aiLeBaiUsableNow(player, c, enemies));
        if (usableCards.length === 1) {
            const only = usableCards[0];
            const couldDraw = only.name === '无中生有' || only.name === '五谷丰登' || only.name === '铁索连环';
            if (!couldDraw && !aiLeBaiCardTriggersHuanwu(player, only)) {
                log(`${player.name} 只有一张能用的牌且无法触发奂舞，直接进入弃牌阶段`);
                advanceToNextPhase();
                return;
            }
        }
        const kind = aiLeBaiNextKind(player);
        if (kind === 'self') {
            if (aiLeBaiSelf(player, enemies)) return;
            if (aiLeBaiOther(player, enemies)) return;
        } else {
            if (aiLeBaiOther(player, enemies)) return;
            if (aiLeBaiSelf(player, enemies)) return;
        }
        if (aiCommonPlay(player)) return;
        aiBaiBanPlay(player, enemies);
    }

    // 各武将 AI 共用的用牌：桃、酒、无中生有、五谷丰登、桃园结义、南蛮入侵、万箭齐发
    function aiCommonPlay(player, onlyType) {
        const _typeOK = (t) => !onlyType || onlyType === t;
        const _atk = onlyType === 'attack';   // 纯进攻模式：只用 酒/决斗/南蛮/万箭（+外部 杀/火攻），不用桃/无中/五谷/桃园/铁索重铸
        if (!_atk && swkTaoAsTrickActive(player)) {
            const _taos = player.hand.filter(c => c.name === '桃' && canUseAsOriginal(player, c));
            const _missing = Math.max(0, player.maxHp - player.hp);
            const _extra = _taos.length - _missing;
            if (_extra > 0) {
                // 多余的桃优先当【顺手牵羊】拿敌方牌，否则当【无中生有】摸牌
                const _snTargets = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p) && (p.hand.length + getAllEquipCards(p).length > 0) && getDistance(player, p) <= 1);
                const _snT = _snTargets.length ? (aiBestEnemy(player, p => _snTargets.indexOf(p) >= 0) || _snTargets[0]) : null;
                if (_snT) {
                    const _pt = _taos[0];
                    const _i = player.hand.indexOf(_pt);
                    if (_i !== -1) {
                        player.hand.splice(_i, 1);
                        discardPile.push(_pt); recordDiscard(player, _pt);
                        log(`${player.name} 将【桃】当作【顺手牵羊】使用（蟠桃）`);
                        showProjectile(player, _snT, '顺手牵羊');
                        triggerFengLiao(player, _snT, 1);
                        onCardUsed(player, false, _pt, [_snT.id]);
                        onTargeted(player, _snT, '顺手牵羊').then(() => {
                            askWuxie('顺手牵羊', _snT, player, 'negative').then(negated => {
                                if (!negated) { pickTargetCard(player, _snT, 'snatch').then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); }
                                else { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }
                            });
                        });
                        return true;
                    }
                }
                const _ptIdx = player.hand.indexOf(_taos[0]);
                if (_ptIdx !== -1) {
                    const _pt = player.hand.splice(_ptIdx, 1)[0];
                    discardPile.push(_pt); recordDiscard(player, _pt);
                    log(`${player.name} 将【桃】当作【无中生有】使用（蟠桃）`);
                    onCardUsed(player, true, _pt, [player.id]);
                    askWuxie('无中生有', player, player, 'positive').then(negated => { if (!negated) { jinGuDraw2(player); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); });
                    return true;
                }
            }
        }
        if (_typeOK('basic') && !_atk && player.hp < player.maxHp) {
            // 通用 AI：不是满血就直接吃桃；姜小弟留给专属 AI 按“桃多才吃”处理，这里不抢吃
            const _isJiangXiaoDi = hasSkill(player, 'xingHun');
            const _jxdTaoCount = player.hand.filter(c => c.name === '桃' && canUseAsOriginal(player, c)).length;
            if (!_isJiangXiaoDi || _jxdTaoCount > player.hp) {
                const ti = player.hand.findIndex(c => c.name === '桃' && canUseAsOriginal(player, c));
                if (ti !== -1) { const tao = player.hand.splice(ti, 1)[0]; discardPile.push(tao); recordDiscard(player, tao); jinGuHeal(player); log(`${player.name} 使用桃回复体力`); triggerFengLiao(player, player, 1); onCardUsed(player, true, tao, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; }
            }
        }
        if ((_typeOK('basic') || _atk) && (!wineUsedThisTurn || lingXinWineOnly(player) || swkXianNiangActive(player))) {
            const hasSha = player.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
            if (hasSha || hasSkill(player, 'hanMo')) { const jiuIdx = player.hand.findIndex(c => c.name === '酒' && canUseAsOriginal(player, c)); if (jiuIdx !== -1) { const jiu = player.hand.splice(jiuIdx, 1)[0]; discardPile.push(jiu); recordDiscard(player, jiu); player.wineBuff = true; if (!jiu._lingXinBasic && !swkXianNiangActive(player)) wineUsedThisTurn = true; if (swkXianNiangActive(player)) player._xianNiangBonus = true; log(`${player.name} 使用酒，下一张杀伤害+1`); triggerFengLiao(player, player, 1); if (hasSkill(player, 'hanMo')) { try { hanMoTrigger(player); } catch (e) {} } onCardUsed(player, true, jiu, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; } }
        }
        const wi = (_typeOK('trick') && !_atk) ? player.hand.findIndex(c => c.name === '无中生有' && canUseAsOriginal(player, c)) : -1;
        if (wi !== -1) { const wz = player.hand.splice(wi, 1)[0]; discardPile.push(wz); recordDiscard(player, wz); log(`${player.name} 使用无中生有`); onCardUsed(player, true, wz, [player.id]); askWuxie('无中生有', player, player, 'positive').then(negated => { if (!negated) { jinGuDraw2(player); triggerFengLiao(player, player, 1); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        const wgIndex = (_typeOK('trick') && !_atk) ? player.hand.findIndex(c => c.name === '五谷丰登' && canUseAsOriginal(player, c)) : -1;
        if (wgIndex !== -1) { const wg = player.hand.splice(wgIndex, 1)[0]; discardPile.push(wg); recordDiscard(player, wg); onCardUsed(player, true, wg, players.filter(p => p.isAlive).map(p => p.id)); useWuGu(player).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        const tyIndex = (_typeOK('trick') && !_atk) ? player.hand.findIndex(c => c.name === '桃园结义' && canUseAsOriginal(player, c)) : -1;
        if (tyIndex !== -1 && player.hp < player.maxHp) { const ty = player.hand.splice(tyIndex, 1)[0]; discardPile.push(ty); recordDiscard(player, ty); log(`${player.name} 使用桃园结义`); onCardUsed(player, true, ty, players.filter(p => p.isAlive).map(p => p.id)); useTaoYuan(player).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        if (_typeOK('trick') || _atk) {
            // 通用 AI：血量充裕或手里【杀】多时使用【决斗】
            const djIdx = player.hand.findIndex(c => c.name === '决斗' && canUseAsOriginal(player, c));
            if (djIdx !== -1) {
                const shaN = player.hand.filter(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c)).length;
                const djEnemies = players.filter(p => p.id !== player.id && p.isAlive && p.identity !== player.identity && !pingDingBlocksTarget(player, p));
                if (djEnemies.length > 0 && (player.hp >= 3 || shaN >= 2)) {
                    const t = aiBestEnemy(player, p => djEnemies.indexOf(p) >= 0) || djEnemies[0];
                    const duelCard = player.hand.splice(djIdx, 1)[0];
                    discardPile.push(duelCard); recordDiscard(player, duelCard);
                    log(`${player.name} 对 ${t.name} 使用决斗`);
                    showProjectile(player, t, '决斗');
                    triggerFengLiao(player, t, 1);
                    onCardUsed(player, false, duelCard, [t.id]);
                    askWuxie('决斗', t, player, 'negative').then(negated => {
                        if (!negated) { resolveDuel(player, t).then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); }
                        else { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }
                    });
                    return true;
                }
            }
            // 通用 AI：重铸【铁索连环】（没有更合适的用法时换一张牌）；纯进攻模式下不重铸
            if (!_atk) {
                const icIdx = player.hand.findIndex(c => c.name === '铁索连环' && canUseAsOriginal(player, c));
                if (icIdx !== -1) {
                    if (recastCard(player, player.hand[icIdx])) {
                        gameSetTimeout(() => aiPlayPhase(player), 800);
                        return true;
                    }
                }
            }
        }
        const nmIndex = (_typeOK('trick') || _atk) ? player.hand.findIndex(c => c.name === '南蛮入侵' && canUseAsOriginal(player, c)) : -1;
        if (nmIndex !== -1) { const nm = player.hand.splice(nmIndex, 1)[0]; discardPile.push(nm); recordDiscard(player, nm); log(`${player.name} 使用南蛮入侵`); onCardUsed(player, false, nm, players.filter(p => p.id !== player.id && p.isAlive).map(p => p.id)); if (players.filter(p => p.id !== player.id && p.isAlive).length === 1) { const only = players.filter(p => p.id !== player.id && p.isAlive)[0]; triggerFengLiao(player, only, 1); } resolveAreaEffect(player, '南蛮入侵').then(() => { gameSetTimeout(() => aiPlayPhase(player), 1000); }); return true; }
        const wjIndex = (_typeOK('trick') || _atk) ? player.hand.findIndex(c => c.name === '万箭齐发' && canUseAsOriginal(player, c)) : -1;
        if (wjIndex !== -1) { const wj = player.hand.splice(wjIndex, 1)[0]; discardPile.push(wj); recordDiscard(player, wj); log(`${player.name} 使用万箭齐发`); onCardUsed(player, false, wj, players.filter(p => p.id !== player.id && p.isAlive).map(p => p.id)); if (players.filter(p => p.id !== player.id && p.isAlive).length === 1) { const only = players.filter(p => p.id !== player.id && p.isAlive)[0]; triggerFengLiao(player, only, 1); } resolveAreaEffect(player, '万箭齐发').then(() => { gameSetTimeout(() => aiPlayPhase(player), 1000); }); return true; }
        return false;
    }

    // 神庞统 AI 阴形态：指定别人的单目标牌（乐不思蜀、兵粮寸断、顺手牵羊、过河拆桥、火攻、借刀杀人）
    function aiSingleTargetTricks(player, enemies, part) {
        if (!enemies || enemies.length === 0) return false;
        // part: 'dismantle' 只出拆/顺，'other' 只出其余单目标锦囊，'shun' 只出顺手牵羊，'huogong' 只出火攻，省略 = 全部
        const _onlyShun = part === 'shun';
        const _wantDS = part !== 'other';
        const _onlyHuo = part === 'huogong';
        const _wantOther = part !== 'dismantle' && !_onlyShun && !_onlyHuo;
        const target = enemies[0];
        const lcIndex = player.hand.findIndex(c => c.name === '乐不思蜀' && canUseAsOriginal(player, c));
        if (_wantOther && lcIndex !== -1 && !judgeHasCard(target, '乐不思蜀')) { const card = player.hand.splice(lcIndex, 1)[0]; log(`${player.name} 对 ${target.name} 使用乐不思蜀`); keepFuForJudge(card); triggerFengLiao(player, target, 1); onCardUsed(player, false, card, [target.id]); onTargeted(player, target, '乐不思蜀').then(() => { askWuxie('乐不思蜀', target, player, 'negative').then(negated => { if (negated) { discardPile.push(card); } else { target.judgeArea.push(card); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); }); return true; }
        const blIndex = player.hand.findIndex(c => c.name === '兵粮寸断' && canUseAsOriginal(player, c));
        if (_wantOther && blIndex !== -1 && !judgeHasCard(target, '兵粮寸断')) { const card = player.hand.splice(blIndex, 1)[0]; log(`${player.name} 对 ${target.name} 使用兵粮寸断`); keepFuForJudge(card); triggerFengLiao(player, target, 1); onCardUsed(player, false, card, [target.id]); onTargeted(player, target, '兵粮寸断').then(() => { askWuxie('兵粮寸断', target, player, 'negative').then(negated => { if (negated) { discardPile.push(card); } else { target.judgeArea.push(card); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); }); return true; }
        const ssIndex = player.hand.findIndex(c => c.name === '顺手牵羊' && canUseAsOriginal(player, c));
        if (_wantDS && ssIndex !== -1 && target.hand.length + getAllEquipCards(target).length > 0) { const card = player.hand.splice(ssIndex, 1)[0]; discardPile.push(card); recordDiscard(player, card); showProjectile(player, target, '顺手牵羊'); triggerFengLiao(player, target, 1); onCardUsed(player, false, card, [target.id]); onTargeted(player, target, '顺手牵羊').then(() => { askWuxie('顺手牵羊', target, player, 'negative').then(negated => { if (!negated) { pickTargetCard(player, target, 'snatch').then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); } else { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); } }); }); return true; }
        const gcIndex = player.hand.findIndex(c => c.name === '过河拆桥' && canUseAsOriginal(player, c));
        if (!_onlyShun && _wantDS && gcIndex !== -1 && target.hand.length + getAllEquipCards(target).length > 0) { const card = player.hand.splice(gcIndex, 1)[0]; discardPile.push(card); recordDiscard(player, card); showProjectile(player, target, '过河拆桥'); triggerFengLiao(player, target, 1); onCardUsed(player, false, card, [target.id]); if (isLuanFengTurn()) { log(`鸾凤回合内禁止弃牌，过河拆桥对 ${target.name} 无效`); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; } onTargeted(player, target, '过河拆桥').then(() => { askWuxie('过河拆桥', target, player, 'negative').then(negated => { if (!negated) { pickTargetCard(player, target, 'dismantle').then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); } else { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); } }); }); return true; }
        const hgIndex = player.hand.findIndex(c => c.name === '火攻' && canUseAsOriginal(player, c));
        if ((_wantOther || _onlyHuo) && hgIndex !== -1 && target.hand.length > 0) { const card = player.hand.splice(hgIndex, 1)[0]; discardPile.push(card); recordDiscard(player, card); showProjectile(player, target, '火攻'); triggerFengLiao(player, target, 1); onCardUsed(player, false, card, [target.id]); if (isLuanFengTurn()) { log(`鸾凤回合内禁止弃牌，火攻对 ${target.name} 无效`); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return true; } useHuoGong(player, target).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return true; }
        const jdIndex = player.hand.findIndex(c => c.name === '借刀杀人' && canUseAsOriginal(player, c));
        if (_wantOther && jdIndex !== -1) {
            const armedEnemy = players.find(p => p.isAlive && p.id !== player.id && p.equipment.weapon && p.identity !== player.identity);
            if (armedEnemy) { const card = player.hand.splice(jdIndex, 1)[0]; discardPile.push(card); recordDiscard(player, card); log(`${player.name} 对 ${armedEnemy.name} 使用借刀杀人`); triggerFengLiao(player, armedEnemy, 1); onCardUsed(player, false, card, [armedEnemy.id]); askWuxie('借刀杀人', armedEnemy, player, 'negative').then(negated => { if (!negated) { useJieDao(player, armedEnemy).then(() => { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); } else { refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); } }); return true; }
        }
        return false;
    }

    // 神庞统 AI：使用铁索连环（真实牌或鸾锁转化牌），并触发凤燎/摸牌
    function aiLuanFengUseIronChain(player, card, targets) {
        const idx = player.hand.indexOf(card);
        if (idx === -1) return false;
        player.hand.splice(idx, 1);
        discardPile.push(card); recordDiscard(player, card); onCardLeaveHand(player, card);
        log(`${player.name} 使用铁索连环（目标数 ${targets.length}）`);
        if (targets.length === 1) triggerFengLiao(player, targets[0], 1);
        onCardUsed(player, targets.includes(player), card, targets.map(t => t.id));
        let k = 0;
        const chainNext = () => {
            if (k >= targets.length) { luanFengDrawForIronChain(player); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; }
            const t = targets[k++];
            fuHaiTryDraw(player, t);
            setTimeout(() => showProjectile(player, t, '铁索连环'), 0);
            askWuxie('铁索连环', t, player, 'neutral').then(negated => {
                if (!negated) useIronChain(player, [t]);
                refreshUI();
                gameSetTimeout(chainNext, 400);
            });
        };
        chainNext();
        return true;
    }

    // 神庞统 AI：阳形态优先用指定自己的牌（非转化的自指牌 > 鸾锁转化的铁索连环），
    // 阴形态优先用指定别人的单目标牌（杀 > 其他牌 > 转化的铁索连环，转化铁索黑 > 红）
    function aiLuanFengPlay(player, enemies) {
        if (!player || !player.isAlive) return;
        const isYang = (player.yinYang || '阳') === '阳';
        const aliveEnemies = (enemies || []).filter(e => e.isAlive);
        const origIdx = (fn) => player.hand.findIndex(c => fn(c) && canUseAsOriginal(player, c));
        const virtualChainCards = player.hand.filter(c => isVirtualCard(player, c));

        if (isYang) {
            if (player.hp < player.maxHp) {
                const ti = origIdx(c => c.name === '桃');
                if (ti !== -1) { const tao = player.hand.splice(ti, 1)[0]; discardPile.push(tao); recordDiscard(player, tao); jinGuHeal(player); log(`${player.name} 使用桃回复体力`); triggerFengLiao(player, player, 1); onCardUsed(player, true, tao, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; }
            }
            if (!wineUsedThisTurn || lingXinWineOnly(player)) {
                const hasSha = player.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c));
                if (hasSha || hasSkill(player, 'hanMo')) { const jiuIdx = origIdx(c => c.name === '酒'); if (jiuIdx !== -1) { const jiu = player.hand.splice(jiuIdx, 1)[0]; discardPile.push(jiu); recordDiscard(player, jiu); player.wineBuff = true; if (!jiu._lingXinBasic) wineUsedThisTurn = true; log(`${player.name} 使用酒，下一张杀伤害+1`); triggerFengLiao(player, player, 1); if (hasSkill(player, 'hanMo')) { try { hanMoTrigger(player); } catch (e) {} } onCardUsed(player, true, jiu, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; } }
            }
            const wi = origIdx(c => c.name === '无中生有');
            if (wi !== -1) { const wz = player.hand.splice(wi, 1)[0]; discardPile.push(wz); recordDiscard(player, wz); log(`${player.name} 使用无中生有`); onCardUsed(player, true, wz, [player.id]); askWuxie('无中生有', player, player, 'positive').then(negated => { if (!negated) { jinGuDraw2(player); triggerFengLiao(player, player, 1); } refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); }); return; }
            const ch = origIdx(c => c.name === '铁索连环');
            if (ch !== -1) { if (aiLuanFengUseIronChain(player, player.hand[ch], [player])) return; }
            if (virtualChainCards.length > 0) { if (aiLuanFengUseIronChain(player, virtualChainCards[0], [player])) return; }
        } else {
            if (aiSingleTargetTricks(player, aliveEnemies, 'dismantle')) return;
            if (aliveEnemies.length > 0 && (!shaUsedThisTurn || hasWeapon(player, '诸葛连弩') || lingXinShaOnly(player))) {
                let nearestEnemy = null; let minDist = Infinity;
                aliveEnemies.forEach(e => { const d = getDistance(player, e); if (d < minDist && d <= getAttackRange(player)) { minDist = d; nearestEnemy = e; } });
                const si = origIdx(c => SHA_NAMES.includes(c.name));
                if (si !== -1 && nearestEnemy) { const sha = player.hand.splice(si, 1)[0]; discardPile.push(sha); recordDiscard(player, sha); if (!sha._lingXinBasic) shaUsedThisTurn = true; let isFire = false; if (sha.name === '杀' && hasWeapon(player, '朱雀羽扇')) { isFire = true; } triggerFengLiao(player, nearestEnemy, 1); onCardUsed(player, false, sha, [nearestEnemy.id]); resolveSha(player, nearestEnemy, sha, false, isFire).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return; }
            }
            if (aiSingleTargetTricks(player, aliveEnemies, 'other')) return;
            if (virtualChainCards.length > 0 && aliveEnemies.length > 0) {
                const sorted = virtualChainCards.slice().sort((a, b) => ((a.color === 'black') ? 0 : 1) - ((b.color === 'black') ? 0 : 1));
                if (aiLuanFengUseIronChain(player, sorted[0], [aliveEnemies[0]])) return;
            }
        }
        if (aiCommonPlay(player)) return;
        aiBaiBanPlay(player, enemies);
    }
    // 异沈烬 AI：优先用【杀】
    function aiShenJinShaPlay(player, enemies) {
        if (!enemies || enemies.length === 0) return false;
        if (shaUsedThisTurn && !hasWeapon(player, '诸葛连弩') && !lingXinShaOnly(player)) return false;
        let nearest = null; let minD = Infinity;
        enemies.forEach(e => { const d = getDistance(player, e); if (d < minD && d <= getAttackRange(player)) { minD = d; nearest = e; } });
        if (!nearest) return false;
        const si = aiPickShaIndex(player);
        if (si === -1) return false;
        const sha = player.hand.splice(si, 1)[0];
        discardPile.push(sha); recordDiscard(player, sha); if (!sha._lingXinBasic) shaUsedThisTurn = true;
        let isFire = false; if (sha.name === '杀' && hasWeapon(player, '朱雀羽扇')) isFire = true;
        triggerFengLiao(player, nearest, 1);
        onCardUsed(player, false, sha, [nearest.id]);
        resolveSha(player, nearest, sha, false, isFire).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); });
        return true;
    }

    function aiBaiBanPlay(player, enemies) {
        // 先拆顺（顺手牵羊 / 过河拆桥），再杀
        if (aiSingleTargetTricks(player, enemies, 'dismantle')) return;
        if (!aiSpGuanYuHoldOnlySha(player) && enemies.length > 0 && (!shaUsedThisTurn || hasWeapon(player, '诸葛连弩') || lingXinShaOnly(player))) {
            let nearestEnemy = null; let minDist = Infinity;
            enemies.forEach(e => { const d = getDistance(player, e); if (d < minDist && d <= getAttackRange(player)) { minDist = d; nearestEnemy = e; } });
            const si = aiPickShaIndex(player);
            if (si !== -1 && nearestEnemy) { const sha = player.hand.splice(si, 1)[0]; discardPile.push(sha); recordDiscard(player, sha); if (!sha._lingXinBasic) shaUsedThisTurn = true; let isFire = false; if (sha.name === '杀' && hasWeapon(player, '朱雀羽扇')) { isFire = true; } triggerFengLiao(player, nearestEnemy, 1); onCardUsed(player, false, sha, [nearestEnemy.id]); resolveSha(player, nearestEnemy, sha, false, isFire).then(() => { gameSetTimeout(() => aiPlayPhase(player), 800); }); return; }
        }
        // 姜小弟（星魂）AI 不主动上装备
        const ei = hasSkill(player, 'xingHun') ? -1 : player.hand.findIndex(c => c.type === 'equip' && canUseAsOriginal(player, c));
        if (ei !== -1) { const eq = player.hand.splice(ei, 1)[0]; equipCard(player, eq); onCardUsed(player, true, eq, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; }
        if (aiSingleTargetTricks(player, enemies, 'other')) return;
        const sdIndex = player.hand.findIndex(c => c.name === '闪电' && canUseAsOriginal(player, c));
        if (sdIndex !== -1 && !judgeHasCard(player, '闪电')) { const card = player.hand.splice(sdIndex, 1)[0]; keepFuForJudge(card); player.judgeArea.push(card); log(`${player.name} 对自己使用闪电`); onCardUsed(player, true, card, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; }
        if (!wineUsedThisTurn || lingXinWineOnly(player)) { const hasSha = player.hand.some(c => SHA_NAMES.includes(c.name) && canUseAsOriginal(player, c)); if (hasSha || hasSkill(player, 'hanMo')) { const jiuIdx = player.hand.findIndex(c => c.name === '酒' && canUseAsOriginal(player, c)); if (jiuIdx !== -1) { const jiu = player.hand.splice(jiuIdx, 1)[0]; discardPile.push(jiu); recordDiscard(player, jiu); player.wineBuff = true; if (!jiu._lingXinBasic) wineUsedThisTurn = true; log(`${player.name} 使用酒，下一张杀伤害+1`); if (hasSkill(player, 'hanMo')) { try { hanMoTrigger(player); } catch (e) {} } onCardUsed(player, true, jiu, [player.id]); refreshUI(); gameSetTimeout(() => aiPlayPhase(player), 800); return; } } }
        advanceToNextPhase();
    }

    function aiDiscardPhase(player) {
        if (isLuanFengTurn()) { refreshUI(); return; }
        const need = Math.max(0, countHandForLimit(player) - getHandLimit(player));
        if (need > 0) {
            const pool = player.hand.filter(c => !c.magnetic && !c.isFu);
            const _wzNoTao = hasSkill(player, 'zhiZhe');   // 武诸葛 AI：弃牌阶段不保留【桃】，当普通牌扔掉
            let dc = 0;
            for (let i = pool.length - 1; i >= 0 && dc < need; i--) { const c = pool[i]; if (c.name !== '闪' && (c.name !== '桃' || _wzNoTao) && player.hand.includes(c)) { const hi = player.hand.indexOf(c); if (hi !== -1) { player.hand.splice(hi, 1); discardPile.push(c); recordDiscard(player, c); onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); dc++; } } }
            for (let i = pool.length - 1; i >= 0 && dc < need; i--) { const c = pool[i]; if (c.name === '闪' && player.hand.includes(c)) { const hi = player.hand.indexOf(c); if (hi !== -1) { player.hand.splice(hi, 1); discardPile.push(c); recordDiscard(player, c); onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); dc++; } } }
            for (let i = pool.length - 1; i >= 0 && dc < need; i--) { const c = pool[i]; if (c.name === '桃' && player.hand.includes(c)) { const hi = player.hand.indexOf(c); if (hi !== -1) { player.hand.splice(hi, 1); discardPile.push(c); recordDiscard(player, c); onMagneticCardLeaveHand(player, c); onCardLeaveHand(player, c); dc++; } } }
            log(`${player.name} 弃置了${dc}张牌`);
        }
        refreshUI();
    }

    function pickTargetCard(user, target, mode) {
        return new Promise((resolve) => {
            const handCount = target.hand.length;
            const equips = getAllEquipCards(target);
            if (handCount === 0 && equips.length === 0) { resolve(); return; }
            const doHand = () => {
                if (target.hand.length === 0) { resolve(); return; }
                let idx = Math.floor(io.rng() * target.hand.length);
                if (!user.isHuman) { let hi = 0; target.hand.forEach((c2, k) => { if (aiCardValue(c2) > aiCardValue(target.hand[hi])) hi = k; }); idx = hi; }
                const card = target.hand.splice(idx, 1)[0];
                if (mode === 'snatch' || mode === 'lanShi') { user.hand.push(card); log(`${user.name} ${mode === 'lanShi' ? '揽士获得' : '顺手牵羊获得'} ${target.name} 的一张手牌`); onMagneticCardLeaveHand(target, card); onCardLeaveHand(target, card); }
                else { discardPile.push(card); recordDiscard(target, card); log(`${user.name} 过河拆桥弃置 ${target.name} 的一张手牌`); onMagneticCardLeaveHand(target, card); onCardLeaveHand(target, card); }
                resolve();
            };
            const doEquip = (eq) => {
                removeEquip(target, eq.slot);
                if (mode === 'snatch' || mode === 'lanShi') { user.hand.push(eq.card); log(`${user.name} ${mode === 'lanShi' ? '揽士获得' : '顺手牵羊获得'} ${target.name} 的装备 ${eq.card.name}`); }
                else { discardPile.push(eq.card); log(`${user.name} 过河拆桥弃置 ${target.name} 的装备 ${eq.card.name}`); }
                resolve();
            };
            if (!user.isHuman) {
                const armorEquip = equips.find(e => e.slot === 'armor');
                const jia1Equip = equips.find(e => e.slot === 'jia1');
                if (armorEquip) { doEquip(armorEquip); return; }
                if (jia1Equip) { doEquip(jia1Equip); return; }
                if (handCount > 0) { doHand(); return; }
                if (equips.length > 0) { doEquip(equips.reduce((a, b) => aiCardValue(b.card) > aiCardValue(a.card) ? b : a)); return; }
                resolve(); return;
            }
            const askEquipThen = () => { const opts = equips.map(e => ({ label: e.card.name, value: e })); requestHumanChoice(`请选择要${(mode === 'snatch' || mode === 'lanShi') ? '获得' : '弃置'}的装备`, opts).then(val => { if (val === undefined || val === null) { resolve(); return; } doEquip(val); }); };
            if (handCount > 0 && equips.length > 0) {
                requestHumanChoice(`目标有手牌和装备，请选择${(mode === 'snatch' || mode === 'lanShi') ? '获得' : '弃置'}哪一类`, [{ label: `一张手牌（随机，共${handCount}张）`, value: 'hand' }, { label: '一件装备', value: 'equip' }]).then(choice => { if (choice === 'hand') { doHand(); } else if (choice === 'equip') { askEquipThen(); } else { resolve(); } });
            } else if (handCount > 0) { doHand(); }
            else if (equips.length > 0) { askEquipThen(); }
            else { resolve(); }
        });
    }

    // 星魂拿牌优先级：桃＞酒＞无中生有＞顺手牵羊＞杀＞决斗＞一般锦囊＞闪＞一般装备
    function xingHunCardScore(card) {
        if (!card) return -1;
        const n = card.name;
        if (n === '桃') return 90;
        if (n === '酒') return 80;
        if (n === '无中生有') return 75;
        if (n === '顺手牵羊') return 70;
        if (SHA_NAMES.includes(n)) return 60;
        if (n === '决斗') return 55;
        if (card.type === 'trick') return 45;
        if (n === '闪') return 35;
        if (card.type === 'equip') return 25;
        return 20;
    }

    // 星魂步骤2：目标为真人时，弹出界面让真人盲选 need 张牌（人类版星魂与 AI 版星魂共用）
    function xingHunPickCardsForHuman(self, top5, B) {
        return new Promise(resolve => {
            const need = Math.min(5, self.hand.length + top5.length);
            pauseGame();
            const modal2 = document.createElement('div');
            modal2.className = 'response-modal'; modal2.style.minWidth = '600px';
            let html2 = `<h3>星魂：${B.name} 请选择 ${need} 张牌</h3><p>这些是${self.name}的手牌（左）和牌堆顶（右），你看不到具体内容。</p>`;
            html2 += `<div class="zone-label">${self.name}的手牌（${self.hand.length}张）</div><div class="response-cards">`;
            self.hand.forEach((c, i) => { html2 += `<div class="response-card xh-b" data-source="hand" data-i="${i}">牌背</div>`; });
            html2 += `</div><div class="zone-label">牌堆顶（${top5.length}张）</div><div class="response-cards">`;
            top5.forEach((c, i) => { html2 += `<div class="response-card xh-b" data-source="top" data-i="${i}">牌背</div>`; });
            html2 += `</div>`;
            modal2.innerHTML = html2;
            document.body.appendChild(modal2);
            const chosenB = [];
            const updateSel = () => { modal2.querySelectorAll('.xh-b').forEach(e => { const s = e.dataset.source, i = parseInt(e.dataset.i); if (chosenB.find(x => x.source === s && x.idx === i)) e.classList.add('multi-selected'); else e.classList.remove('multi-selected'); }); };
            modal2.querySelectorAll('.xh-b').forEach(el => {
                el.onclick = () => { const s = el.dataset.source, i = parseInt(el.dataset.i); const pos = chosenB.findIndex(x => x.source === s && x.idx === i); if (pos === -1) { if (chosenB.length < need) chosenB.push({ source: s, idx: i }); } else chosenB.splice(pos, 1); updateSel(); };
            });
            const okBtn = document.createElement('button'); okBtn.textContent = '确认';
            okBtn.onclick = () => { if (chosenB.length !== need) { alert(`请选择 ${need} 张`); return; } modal2.remove(); resumeGame(); resolve(chosenB.slice()); };
            const cancelBtn = document.createElement('button'); cancelBtn.textContent = '取消';
            cancelBtn.onclick = () => { modal2.remove(); resumeGame(); resolve(null); };
            modal2.appendChild(okBtn); modal2.appendChild(cancelBtn);
        });
    }

    // AI 姜小弟的星魂：按优先级把牌堆顶的好牌换进手牌，再让目标盲选并结算其中的杀
    function aiUseXingHun(player) {
        return new Promise((resolve) => {
            if (currentPhase !== '出牌阶段' || !player.isAlive || !hasSkill(player, 'xingHun') || xinghunUsedThisTurn) { resolve(); return; }
            xinghunUsedThisTurn = true;
            onCardUsed(player, true, null, [player.id]);
            const top5 = [];
            for (let i = 0; i < 5; i++) { const c = drawCard(); if (c) top5.push(c); }
            log(`星魂：亮出牌堆顶 ${top5.length} 张牌`);
            const handBefore = player.hand.slice();
            // 把手牌与亮出的牌合并后按优先级排序：前 hand 张进手牌，其余留在牌堆顶
            const all = [];
            player.hand.forEach((c, i) => all.push({ card: c, score: xingHunCardScore(c), order: i }));
            top5.forEach((c, i) => all.push({ card: c, score: xingHunCardScore(c), order: 1000 + i }));
            all.sort((a, b) => (b.score - a.score) || (a.order - b.order));
            const keep = all.slice(0, player.hand.length).map(x => x.card);
            const rest = all.slice(player.hand.length).map(x => x.card);
            const swapped = rest.filter(c => top5.indexOf(c) === -1).length;
            const gained = keep.filter(c => top5.indexOf(c) !== -1);
            player.hand.length = 0;
            keep.forEach(c => player.hand.push(c));
            top5.length = 0;
            rest.forEach(c => top5.push(c));
            for (let i = top5.length - 1; i >= 0; i--) deckPile.push(top5[i]);
            updateDeckCount();
            log(`星魂：按优先级交换 ${swapped} 张牌` + (gained.length ? `，AI 拿入 ${gained.map(c => c.name).join('、')}` : ''));
            handBefore.forEach(c => { if (c && c.magnetic && player.hand.indexOf(c) === -1) onMagneticCardLeaveHand(player, c); });
            refreshUI();
            const others = players.filter(p => p.isAlive && p.id !== player.id);
            if (others.length === 0) { resolve(); return; }
            const enemies = others.filter(p => p.identity !== player.identity);
            const pool = enemies.length ? enemies : others;
            const B = pool.slice().sort((a, b) => (a.hp - b.hp) || (a.hand.length - b.hand.length))[0];
            const afterB = () => {
                const need = Math.min(5, player.hand.length + top5.length);
                const poolForB = [];
                player.hand.forEach((c, i) => poolForB.push({ source: 'hand', idx: i, card: c }));
                top5.forEach((c, i) => poolForB.push({ source: 'top', idx: i, card: c }));
                const settle = (chosenB) => {
                    const shaList = [];
                    chosenB.forEach(x => {
                        const card = x.card || (x.source === 'hand' ? player.hand[x.idx] : top5[x.idx]);
                        if (card && SHA_NAMES.includes(card.name)) shaList.push({ card });
                    });
                    log(`星魂：${B.name} 选出的牌中有 ${shaList.length} 张【杀】`);
                    let k = 0;
                    const useNext = () => {
                        if (k >= shaList.length) { refreshUI(); resolve(); return; }
                        const item = shaList[k++];
                        const _wasInHand = player.hand.indexOf(item.card) !== -1;
                        [player.hand, top5].forEach(arr => { const i = arr.indexOf(item.card); if (i !== -1) arr.splice(i, 1); });
                        const di = deckPile.indexOf(item.card); if (di !== -1) deckPile.splice(di, 1);
                        discardPile.push(item.card); recordDiscard(player, item.card);
                        if (_wasInHand && item.card.magnetic) onMagneticCardLeaveHand(player, item.card);
                        updateDeckCount(); refreshUI();
                        onCardUsed(player, false, item.card, [B.id]);
                        resolveSha(player, B, item.card, false, false, true).then(() => { gameSetTimeout(useNext, 400); });
                    };
                    useNext();
                };
                if (B.isHuman) {
                    // 目标为真人：由真人自己盲选牌
                    xingHunPickCardsForHuman(player, top5, B).then(chosenB => {
                        if (!chosenB) { refreshUI(); resolve(); return; }   // 真人取消
                        settle(chosenB);
                    });
                    return;
                }
                const chosenB = poolForB.slice().sort((a, b) => aiCardValue(b.card) - aiCardValue(a.card)).slice(0, need);
                log(`星魂：${B.name}（AI）选择 ${need} 张牌`);
                if (gameMode === 'ai') {
                    aiDemoBusy = true;
                    aiDemoChoice(`星魂：${B.name}（AI）选择 ${need} 张牌`, poolForB.map(x0 => `${x0.card.suit}${x0.card.point} ${x0.card.name}`), chosenB.map(x0 => `${x0.card.suit}${x0.card.point} ${x0.card.name}`)).catch(() => {}).then(() => { aiDemoBusy = false; settle(chosenB); });
                } else settle(chosenB);
            };
            if (gameMode === 'ai') {
                aiDemoBusy = true;
                aiDemoChoice('星魂：选择一名其他角色（由其盲选牌）', others.map(p => p.name), [B.name]).catch(() => {}).then(() => { aiDemoBusy = false; afterB(); });
            } else afterB();
        });
    }

    // 【技能·星魂】出牌阶段限一次
    function xingHun() {
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self.isHuman || !self.isAlive || !hasSkill(self, 'xingHun')) return;
        if (xinghunUsedThisTurn) { log('星魂本回合已发动过'); return; }
        xinghunUsedThisTurn = true;
        onCardUsed(self, true, null, [self.id]);
        const top5 = [];
        for (let i = 0; i < 5; i++) { const c = drawCard(); if (c) top5.push(c); }
        log(`星魂：亮出牌堆顶 ${top5.length} 张牌`);
        const handBefore = self.hand.slice();
        // 接缝：联机/无头引擎用 ask 完成两步交互（避免自建弹窗在服务端永远 resolve）
        if (io.askOverride) {
            io.askOverride('reorderTop', {
                title: '星魂 · 步骤1：与手牌交换 / 排序',
                top: top5.slice(), hand: self.hand.slice(), allowHandSwap: true
            }).then(ans => {
                const byUid = new Map(top5.map(c => [c.uid, c]));
                self.hand.forEach(c => byUid.set(c.uid, c));
                const order = (ans && Array.isArray(ans.order)) ? ans.order : [];
                const finalTop = [];
                order.forEach(u => { const c = byUid.get(u); if (c && finalTop.indexOf(c) === -1 && finalTop.length < top5.length) finalTop.push(c); });
                top5.forEach(c => { if (finalTop.indexOf(c) === -1 && finalTop.length < top5.length) finalTop.push(c); });
                // 交换：进了牌堆顶的手牌移出手牌；被换下来的牌堆顶牌进手牌
                finalTop.forEach(c => { const hi = self.hand.indexOf(c); if (hi !== -1) self.hand.splice(hi, 1); });
                top5.forEach(c => { if (finalTop.indexOf(c) === -1) self.hand.push(c); });
                top5.length = 0; finalTop.forEach(c => top5.push(c));
                for (let i = top5.length - 1; i >= 0; i--) deckPile.push(top5[i]);
                updateDeckCount();
                log('星魂：交换排序完成');
                handBefore.forEach(c => { if (c && c.magnetic && self.hand.indexOf(c) === -1) onMagneticCardLeaveHand(self, c); });
                const others = players.filter(p => p.isAlive && p.id !== self.id);
                if (others.length === 0) { refreshUI(); return; }
                requestHumanChoice('星魂：选择一名其他角色', others.map(p => ({ label: p.name, value: p }))).then(Bv => {
                    const B = Bv || null;
                    if (!B) { refreshUI(); return; }
                    const poolSize = self.hand.length + top5.length;
                    const need = Math.min(5, poolSize);
                    io.askOverride('pickFaceDown', {
                        title: '星魂：' + B.name + ' 请选择 ' + need + ' 张牌（看不到牌面）',
                        handCount: self.hand.length, topCount: top5.length, need: need
                    }).then(list => {
                        const chosen = (Array.isArray(list) ? list : []).filter(x => x && (x.source === 'hand' ? self.hand[x.idx] : top5[x.idx])).slice(0, need);
                        const shaList = [];
                        chosen.forEach(x => {
                            const srcArr = x.source === 'hand' ? self.hand : top5;
                            const card = srcArr[x.idx];
                            if (card && SHA_NAMES.includes(card.name)) shaList.push({ card });
                        });
                        log(`星魂：${B.name} 选出的牌中有 ${shaList.length} 张【杀】`);
                        let k = 0;
                        const useNext = () => {
                            if (k >= shaList.length) { refreshUI(); return; }
                            const item = shaList[k++];
                            // 从手牌/牌堆顶池里移除，并从真实牌堆里摘掉，避免同一张牌重复结算
                            const _wasInHand = self.hand.indexOf(item.card) !== -1;
                            [self.hand, top5].forEach(arr => { const i = arr.indexOf(item.card); if (i !== -1) arr.splice(i, 1); });
                            const di = deckPile.indexOf(item.card); if (di !== -1) deckPile.splice(di, 1);
                            discardPile.push(item.card); recordDiscard(self, item.card);
                            if (_wasInHand && item.card.magnetic) onMagneticCardLeaveHand(self, item.card);
                            updateDeckCount();
                            onCardUsed(self, false, item.card, [B.id]);
                            resolveSha(self, B, item.card, false, false, true).then(() => { gameSetTimeout(useNext, 400); });
                        };
                        useNext();
                    });
                });
            });
            return;
        }
        const xingHunMagLeft = new Set();
        pauseGame();
        const modal = document.createElement('div');
        modal.className = 'response-modal';
        modal.style.minWidth = '700px';
        const renderZones = () => {
            let html = `<h3>星魂 · 步骤1：交换与排序</h3><p>点击选中两张牌即立刻交换（再点一次可取消选中）：手牌⇄牌堆顶、或牌堆顶两张互换位置。完成后点确认。</p>`;
            html += `<div class="zone-label">你的手牌（点击选一张）</div><div class="response-cards">`;
            self.hand.forEach((c, i) => { html += `<div class="response-card xh-hand" data-i="${i}">${c.suit}${c.point} ${c.name}${c.isFu && c.fu ? '（赋：' + c.fu + '）' : ''}</div>`; });
            html += `</div><div class="zone-label">牌堆顶 5 张（点击选一张/两张排序）</div><div class="response-cards">`;
            top5.forEach((c, i) => { html += `<div class="response-card xh-top" data-i="${i}">${c.suit}${c.point} ${c.name}</div>`; });
            html += `</div>`;
            return html;
        };
        modal.innerHTML = renderZones();
        document.body.appendChild(modal);
        // 选中两张牌 → 立刻交换（不再需要"交换"按钮）
        let picked = [];   // [{ source: 'hand' | 'top', idx }]
        const syncSel = () => {
            modal.querySelectorAll('.xh-hand, .xh-top').forEach(el => {
                const source = el.classList.contains('xh-hand') ? 'hand' : 'top';
                const i = parseInt(el.dataset.i);
                const on = picked.some(x => x.source === source && x.idx === i);
                if (on) el.classList.add('multi-selected'); else el.classList.remove('multi-selected');
            });
        };
        const swapPicked = (a, b) => {
            const arrA = (a.source === 'hand') ? self.hand : top5;
            const arrB = (b.source === 'hand') ? self.hand : top5;
            const cardA = arrA[a.idx];
            const cardB = arrB[b.idx];
            if (a.source === 'hand' && b.source === 'top' && cardA && cardA.magnetic) xingHunMagLeft.add(cardA);
            if (b.source === 'hand' && a.source === 'top' && cardB && cardB.magnetic) xingHunMagLeft.add(cardB);
            const tmp = arrA[a.idx];
            arrA[a.idx] = arrB[b.idx];
            arrB[b.idx] = tmp;
        };
        const redraw = () => {
            picked = [];
            modal.innerHTML = renderZones();
            modal.appendChild(confirmBtn);
            bind();
            syncSel();
        };
        const bind = () => {
            modal.querySelectorAll('.xh-hand, .xh-top').forEach(el => {
                el.onclick = () => {
                    const source = el.classList.contains('xh-hand') ? 'hand' : 'top';
                    const i = parseInt(el.dataset.i);
                    const pos = picked.findIndex(x => x.source === source && x.idx === i);
                    if (pos !== -1) { picked.splice(pos, 1); syncSel(); return; }   // 再点一次 = 取消选中
                    picked.push({ source: source, idx: i });
                    if (picked.length === 2) {
                        swapPicked(picked[0], picked[1]);   // 选满两张 → 直接交换
                        redraw();
                    } else {
                        syncSel();
                    }
                };
            });
        };
        bind();
        const confirmBtn = document.createElement('button'); confirmBtn.textContent = '确认';
        confirmBtn.onclick = () => {
            modal.remove(); resumeGame();
            for (let i = top5.length - 1; i >= 0; i--) { deckPile.push(top5[i]); }
            updateDeckCount();
            log(`星魂：交换排序完成`);
            {
                const leftMag = new Set();
                handBefore.forEach(c => { if (c && c.magnetic && self.hand.indexOf(c) === -1) leftMag.add(c); });
                xingHunMagLeft.forEach(c => { if (c && c.magnetic && self.hand.indexOf(c) === -1) leftMag.add(c); });
                leftMag.forEach(c => onMagneticCardLeaveHand(self, c));
            }
            const others = players.filter(p => p.isAlive && p.id !== self.id);
            if (others.length === 0) { refreshUI(); return; }
            const pickB = () => new Promise(res => { requestHumanChoice('星魂：选择一名其他角色', others.map(p => ({ label: p.name, value: p }))).then(v => res(v || null)); });
            pickB().then(B => {
                if (!B) { refreshUI(); return; }
                const poolForB = [];
                self.hand.forEach((c, i) => poolForB.push({ source: 'hand', idx: i, card: c }));
                top5.forEach((c, i) => poolForB.push({ source: 'top', idx: i, card: c }));
                const need = Math.min(5, poolForB.length);
                const doSettle = (chosenB) => {
                    const shaList = [];
                    chosenB.forEach(x => { const srcArr = x.source === 'hand' ? self.hand : top5; const card = srcArr[x.idx]; if (card && SHA_NAMES.includes(card.name)) shaList.push({ source: x.source, idx: x.idx, card }); });
                    log(`星魂：${B.name} 选出的牌中有 ${shaList.length} 张【杀】`);
                    let k = 0;
                    const useNext = () => { if (k >= shaList.length) { refreshUI(); return; } const item = shaList[k++]; const srcArr = item.source === 'hand' ? self.hand : top5; const realIdx = srcArr.indexOf(item.card); if (realIdx !== -1) srcArr.splice(realIdx, 1); discardPile.push(item.card); if (item.source === 'hand' && item.card.magnetic) onMagneticCardLeaveHand(self, item.card); resolveSha(self, B, item.card, false, false, true).then(() => { gameSetTimeout(useNext, 400); }); };
                    useNext();
                };
                if (!B.isHuman) {
                    const chosenB = poolForB.slice().sort((a, b) => aiCardValue(b.card) - aiCardValue(a.card)).slice(0, need);
                    log(`星魂：${B.name}（AI）选择 ${need} 张牌`);
                    doSettle(chosenB);
                    return;
                }
                pauseGame();
                const modal2 = document.createElement('div');
                modal2.className = 'response-modal'; modal2.style.minWidth = '600px';
                let html2 = `<h3>星魂：${B.name} 请选择 ${need} 张牌</h3><p>这些是姜小弟的手牌（左）和牌堆顶（右），你看不到具体内容。</p>`;
                html2 += `<div class="zone-label">姜小弟的手牌（${self.hand.length}张）</div><div class="response-cards">`;
                self.hand.forEach((c, i) => { html2 += `<div class="response-card xh-b" data-source="hand" data-i="${i}">牌背</div>`; });
                html2 += `</div><div class="zone-label">牌堆顶（${top5.length}张）</div><div class="response-cards">`;
                top5.forEach((c, i) => { html2 += `<div class="response-card xh-b" data-source="top" data-i="${i}">牌背</div>`; });
                html2 += `</div>`;
                modal2.innerHTML = html2;
                document.body.appendChild(modal2);
                const chosenB = [];
                const updateSel = () => { modal2.querySelectorAll('.xh-b').forEach(e => { const s = e.dataset.source, i = parseInt(e.dataset.i); if (chosenB.find(x => x.source === s && x.idx === i)) e.classList.add('multi-selected'); else e.classList.remove('multi-selected'); }); };
                modal2.querySelectorAll('.xh-b').forEach(el => {
                    el.onclick = () => { const s = el.dataset.source, i = parseInt(el.dataset.i); const pos = chosenB.findIndex(x => x.source === s && x.idx === i); if (pos === -1) { if (chosenB.length < need) chosenB.push({ source: s, idx: i }); } else chosenB.splice(pos, 1); updateSel(); };
                });
                const okBtn = document.createElement('button'); okBtn.textContent = '确认';
                okBtn.onclick = () => { if (chosenB.length !== need) { alert(`请选择 ${need} 张`); return; } modal2.remove(); resumeGame(); doSettle(chosenB); };
                const cancelBtn = document.createElement('button'); cancelBtn.textContent = '取消';
                cancelBtn.onclick = () => { modal2.remove(); resumeGame(); refreshUI(); };
                modal2.appendChild(okBtn); modal2.appendChild(cancelBtn);
            });
        };
        modal.appendChild(confirmBtn);
    }

    function doEquipNow(self, card) {
        if (isCardVirtualIronChain(self, card)) { log(`【${card.name}】被视为铁索连环，无法装备`); return; }
        const idx = self.hand.indexOf(card); if (idx !== -1) self.hand.splice(idx, 1);
        equipCard(self, card);
        triggerFengLiao(self, self, 1);
        onCardUsed(self, true, card, [self.id]);
        onCardLeaveHand(self, card);
        selectedHandCard = null; selectedIronChainTargets = []; refreshUI();
    }

    // 把赋装备当"赋牌名"使用
    function useAsFuName(self, card, fuName) {
        // 简化：直接调用 useSelectedCard 的核心逻辑
        // 设置 selectedHandCard 为 card，然后模拟"用赋名"
        selectedHandCard = card;
        // 用一个标记让 useSelectedCard 知道用赋名
        card._forceFuName = fuName;
        useSelectedCard();
        delete card._forceFuName;
    }

function playSelectedEquip() {
        if (!selectedHandCard || animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex]; if (!self.isAlive) return;
        const card = selectedHandCard;
        // 赋装备：若赋牌名当前可用，弹窗问
        const isEquipCard = (card.type === 'equip');
        if (card.isFu && card.fu) {
            const selfUsable = isEquipCard;   // 装备本身可用（这里在装备按钮下）
            const fuUsable = canUseNameNow(self, card.fu);
            if (selfUsable && fuUsable) {
                requestHumanChoice(`赋牌【${card.name}】：选择用法`, [
                    { label: `当装备使用：${card.name}`, value: 'equip' },
                    { label: `当赋牌名使用：${card.fu}`, value: 'fu' }
                ]).then(choice => {
                    if (choice === 'fu') {
                        // 当赋牌名用 → 走 useSelectedCard 逻辑（但按钮是装备按钮，手动触发）
                        selectedHandCard = card;
                        // 临时改名为赋名，走使用逻辑
                        useAsFuName(self, card, card.fu);
                    } else if (choice === 'equip') {
                        doEquipNow(self, card);
                    }
                });
                return;
            } else if (fuUsable && !selfUsable) {
                useAsFuName(self, card, card.fu); return;
            }
            // 否则（装备本身可用，赋名不可用）→ 直接装备
        }
        if (!isEquipCard) { log('该牌不是装备'); return; }
        doEquipNow(self, card);
    }

    function useSelectedCard() {
        // 返回 null = 正常开始结算；返回字符串 = 被拦下的原因（联机 intent 会把它报回去）
        if (!selectedHandCard) { log('出牌：没有选中手牌'); return '没有选中手牌'; }
        if (currentPhase !== '出牌阶段') { log(`出牌：当前阶段是「${currentPhase}」，不是出牌阶段`); return '当前阶段是「' + currentPhase + '」，不是出牌阶段'; }
        if (animationLock) { log('出牌：动画锁未释放（animationLock=true），本次忽略'); return '上一步还在结算，请稍等一下再出牌'; }
        if (pauseCount > 0) { log(`出牌：引擎正在等待输入（pause=${pauseCount}），本次忽略`); return '引擎正在等待输入（pause=' + pauseCount + '）'; }
        const self = players[currentPlayerIndex];
        if (!self.isHuman || !self.isAlive) return '不是可操作的玩家';
        const card = selectedHandCard;
        // 智哲：复制牌收回后本回合不能再使用/打出
        if (card._zhiZheLocked) { log('智哲：这张复制牌本回合不能再使用或打出'); return '智哲：这张复制牌本回合不能再使用'; }
        // 白莲：杀只能当无中生有或桃使用（防止选牌时还没选牌名就直接用掉）
        if (hasSkill(self, 'baiLian') && SHA_NAMES.includes(card.name) && selectedEffectiveName !== '无中生有' && selectedEffectiveName !== '桃') {
            log('白莲：你的【杀】只能当作【无中生有】或【桃】使用');
            return '白莲：杀只能当无中生有或桃使用';
        }
        // 据陲：被禁止的牌类别
        if (self.forbidTypes && self.forbidTypes.indexOf(card.type) !== -1) { log(`据陲：你本回合不能使用${typeName(card.type)}`); return '据陲：本回合不能使用' + typeName(card.type); }
        const forceFuName = card._forceFuName || null;
        const wasted = isCardVirtualIronChain(self, card) && card.name !== '铁索连环' && !(hasSkill(self, 'tieSuo') && isVirtualCard(self, card));
        animationLock = true;
        setTimeout(() => {
          try {
            animationLock = false;
            if (pauseCount > 0) {
                log('出牌被忽略：引擎正在等待输入（pause=' + pauseCount + '），请先完成弹出的选择');
                refreshUI(); return;
            }
            // 赋牌：若本身牌名和赋牌名都可用，弹窗选
            // doUse：先结算【情势】（武诸葛），再执行真正的用牌逻辑，避免两个弹窗叠在一起
            const doUse = (cardRef, usedName, forceOriginal) => {
                qingShiBonus = false;   // 清掉上一张牌可能残留的加成
                const effNameForQingShi = usedName || cardRef.name;
                // 孙悟空·蟠桃：本阶段内【桃】可当作一张非伤害锦囊使用
                if (effNameForQingShi === '桃' && swkTaoAsTrickActive(self) && (usedName || cardRef.name) === '桃') {
                    const _jjNames = ['无中生有', '过河拆桥', '顺手牵羊', '桃园结义', '五谷丰登', '铁索连环', '乐不思蜀', '兵粮寸断'];
                    requestHumanChoice('蟠桃：将【桃】当作一张非伤害锦囊使用', _jjNames.map(n => ({ label: `当【${n}】使用`, value: n })), self).then(v => {
                        qingShiTry(self, { name: v || effNameForQingShi, suit: cardRef.suit, point: cardRef.point })
                            .then(() => doUseNow(cardRef, v || usedName, forceOriginal));
                    });
                    return;
                }
                qingShiTry(self, { name: effNameForQingShi, suit: cardRef.suit, point: cardRef.point })
                    .then(() => doUseNow(cardRef, usedName, forceOriginal));
            };
            const doUseNow = (cardRef, usedName, forceOriginal) => {
                const effectiveName = usedName || cardRef.name;
                // forceOriginal：鸾索（虚拟铁索）的牌，玩家选择"按原牌使用"时不走铁索分支
                const isVirtual = !forceOriginal && hasSkill(self, 'tieSuo') && isVirtualCard(self, cardRef);
                if (isVirtual || effectiveName === '铁索连环') {
                    const targets = selectedIronChainTargets.map(i => players[i]).filter(p => p && p.isAlive);
                    if (targets.length === 0) { log('请至少选择一个目标'); refreshUI(); return; }
                    const index = self.hand.indexOf(cardRef);
                    if (index !== -1) self.hand.splice(index, 1);
                    discardPile.push(cardRef); recordDiscard(self, cardRef); onCardLeaveHand(self, cardRef);
                    log(`你使用铁索连环（目标数 ${targets.length}）`);
                    if (targets.length === 1) triggerFengLiao(self, targets[0], 1);
                    onCardUsed(self, targets.includes(self), cardRef, targets.map(t => t.id));
                    let k = 0;
                    const chainNext = () => { if (k >= targets.length) { luanFengDrawForIronChain(self); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; } const t = targets[k++]; fuHaiTryDraw(self, t); setTimeout(() => showProjectile(self, t, '铁索连环'), 0); askWuxie('铁索连环', t, self, 'neutral').then(negated => { if (!negated) { useIronChain(self, [t]); } refreshUI(); gameSetTimeout(chainNext, 400); }); };
                    chainNext();
                    return;
                }
                if (wasted) { log(`【${cardRef.name}】被视为铁索连环，无法作为原牌使用`); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; }
                if (effectiveName === '闪电') {
                    if (judgeHasCard(self, '闪电')) {
                        log('你的判定区已有【闪电】，无法再次使用');
                        selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return;
                    }
                    const index = self.hand.indexOf(cardRef);
                    if (index !== -1) self.hand.splice(index, 1);
                    keepFuForJudge(cardRef);                  // 赋牌：判定结束后才变回原牌名
                    self.judgeArea.push(cardRef);             // 闪电进入自己的判定区
                    onCardUsed(self, true, cardRef, [self.id]);
                    log(`你对自己使用闪电`); triggerFengLiao(self, self, 1);
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return;
                }
                const index = self.hand.indexOf(cardRef);
                if (index !== -1) self.hand.splice(index, 1);
                discardPile.push(cardRef); recordDiscard(self, cardRef); onCardLeaveHand(self, cardRef);
                log(`你使用了 ${effectiveName}`);
                if (effectiveName === '桃') {
                    if (mingHongCancel(self, 'heal')) { /* 明洪：回复被取消 */ }
                    else if (self.hp < self.maxHp) { jinGuHeal(self); log('回复一点体力'); triggerFengLiao(self, self, 1); }
                    onCardUsed(self, true, cardRef, [self.id]);
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                } else if (effectiveName === '酒') {
                    self.wineBuff = true; if (!(cardRef && cardRef._lingXinBasic) && !swkXianNiangActive(self)) wineUsedThisTurn = true;
                    if (swkXianNiangActive(self)) { self._xianNiangBonus = true; log('仙酿：下一次造成伤害时 +1 并获得目标伤害张手牌'); }
                    log('酒生效：下一张杀伤害+1'); triggerFengLiao(self, self, 1);
                    try { hanMoTrigger(self); } catch (e) {}   // 令：酣墨
                    onCardUsed(self, true, cardRef, [self.id]);
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                } else if (effectiveName === '无中生有') {
                    onCardUsed(self, true, cardRef, [self.id]);
                    askWuxie('无中生有', self, self, 'positive').then(negated => { if (!negated) { jinGuDraw2(self); log('摸了两张牌'); triggerFengLiao(self, self, 1); } selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); });
                }
                else if (effectiveName === '五谷丰登') { onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); useWuGu(self); }
                else if (effectiveName === '桃园结义') { onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); useTaoYuan(self); }
                else if (effectiveName === '南蛮入侵') { const others = players.filter(p => p.id !== self.id && p.isAlive); onCardUsed(self, false, cardRef, others.map(p => p.id)); if (others.length === 1) { triggerFengLiao(self, others[0], 1); } selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); resolveAreaEffect(self, '南蛮入侵'); }
                else if (effectiveName === '万箭齐发') { const others = players.filter(p => p.id !== self.id && p.isAlive); onCardUsed(self, false, cardRef, others.map(p => p.id)); if (others.length === 1) { triggerFengLiao(self, others[0], 1); } selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); resolveAreaEffect(self, '万箭齐发'); }
                else if (effectiveName === '决斗') {
                    if (selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (t && t.isAlive) { showProjectile(self, t, '决斗'); triggerFengLiao(self, t, 1); onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); askWuxie('决斗', t, self, 'negative').then(negated => { if (!negated) resolveDuel(self, t); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); return; } }
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (effectiveName === '火攻') {
                    if (selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (t && t.isAlive && t.hand.length > 0) { showProjectile(self, t, '火攻'); triggerFengLiao(self, t, 1); onCardUsed(self, selectedTargetPlayer === self.id, cardRef, [selectedTargetPlayer]); useHuoGong(self, t).then(() => { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); return; } }
                    log('火攻需要目标有手牌');
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (effectiveName === '乐不思蜀' || effectiveName === '兵粮寸断') {
                    if (selectedTargetPlayer !== null && selectedTargetPlayer !== self.id) {
                        const t = players[selectedTargetPlayer];
                        if (t && t.isAlive) {
                            if (judgeHasCard(t, effectiveName)) {
                                log(`${t.name} 的判定区已有【${effectiveName}】，无法再次使用`);
                                selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return;
                            }
                            log(`你对 ${t.name} 使用${effectiveName}`); triggerFengLiao(self, t, 1);
                            onCardUsed(self, false, cardRef, [selectedTargetPlayer]);
                            const cardRef2 = cardRef;
                            keepFuForJudge(cardRef2);   // 赋牌：判定结束后才变回原牌名
                            onTargeted(self, t, effectiveName).then(() => { askWuxie(effectiveName, t, self, 'negative').then(negated => { if (negated) { discardPile.push(cardRef2); } else { t.judgeArea.push(cardRef2); } selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); });
                            return;
                        }
                    } else log('延时锦囊需对他人使用');
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (effectiveName === '顺手牵羊') {
                    if (selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (t && t.isAlive && (t.hand.length + getAllEquipCards(t).length > 0)) { showProjectile(self, t, '顺手牵羊'); triggerFengLiao(self, t, 1); onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); onTargeted(self, t, '顺手牵羊').then(() => { askWuxie('顺手牵羊', t, self, 'negative').then(negated => { if (!negated) { pickTargetCard(self, t, 'snatch').then(() => { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); } else { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); } }); }); return; } }
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (effectiveName === '过河拆桥') {
                    if (selectedTargetPlayer !== null) { const t = players[selectedTargetPlayer]; if (t && t.isAlive && (t.hand.length + getAllEquipCards(t).length > 0)) { showProjectile(self, t, '过河拆桥'); triggerFengLiao(self, t, 1); onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); if (isLuanFengTurn()) { log(`鸾凤回合内禁止弃牌，过河拆桥对 ${t.name} 无效`); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; } onTargeted(self, t, '过河拆桥').then(() => { askWuxie('过河拆桥', t, self, 'negative').then(negated => { if (!negated) { pickTargetCard(self, t, 'dismantle').then(() => { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); } else { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); } }); }); return; } }
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (effectiveName === '借刀杀人') {
                    if (selectedTargetPlayer !== null) { const A = players[selectedTargetPlayer]; if (A && A.isAlive && A.equipment.weapon) { log(`你对 ${A.name} 使用借刀杀人`); onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []); askWuxie('借刀杀人', A, self, 'negative').then(negated => { if (!negated) { useJieDao(self, A).then(() => { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }); } else { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); } }); return; } }
                    log('借刀杀人需要目标有武器');
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else if (SHA_NAMES.includes(effectiveName) && selectedTargetPlayer !== null) {
                    const t = players[selectedTargetPlayer];
                    if (t && t.isAlive) {
                        log(`【杀】目标=${t.name} 距离=${getDistance(self, t)} 攻击范围=${getAttackRange(self)} 本回合已用杀=${shaUsedThisTurn}`);
                        if (getDistance(self, t) > getAttackRange(self) && !ziJinIgnoreLimit(self, t)) { log('距离超过攻击范围'); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; }
                        const _lxFree = !!(cardRef && cardRef._lingXinBasic);
                        if (!_lxFree && shaUsedThisTurn && !hasWeapon(self, '诸葛连弩') && !ziJinIgnoreLimit(self, t) && (self.extraShaThisTurn || 0) <= 0) { log('本回合已使用过杀'); selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); return; }
                        if (!_lxFree && shaUsedThisTurn && (self.extraShaThisTurn || 0) > 0 && !hasWeapon(self, '诸葛连弩')) {
                            self.extraShaThisTurn -= 1;
                            log(`质检：额外出杀次数 -1（剩 ${self.extraShaThisTurn}）`);
                        }
                        if (!_lxFree) shaUsedThisTurn = true;
                        triggerFengLiao(self, t, 1);
                        onCardUsed(self, false, cardRef, selectedTargetPlayer !== null ? [selectedTargetPlayer] : []);
                        let isFire = false;
                        if (effectiveName === '杀' && hasWeapon(self, '朱雀羽扇')) { if (confirm('是否发动朱雀羽扇，将普通杀当火杀使用？')) { isFire = true; log('你发动朱雀羽扇，普通杀视为火杀'); } }
                        resolveSha(self, t, cardRef, false, isFire);
                    }
                    selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI();
                }
                else { selectedHandCard = null; selectedTargetPlayer = null; selectedIronChainTargets = []; refreshUI(); }
            };

            // 鸾锁：被锁定的牌【只能】当【铁索连环】使用（规则如此，不再给"按原牌使用"的选项）
            // 旧版这里弹过二选一，导致锁定牌能绕过鸾锁当原牌用（规则外）

            // 【格定】：红桃牌可以"按原牌"或"当展示的牌"——让玩家二选一
            const _gd = self.geDingName;
            if (_gd && _gd !== card.name && card.suit === '♥') {
                requestHumanChoice(`【格定】${card.name}：怎么使用？`, [
                    { label: `按原牌使用：${card.name}`, value: 'orig' },
                    { label: `当【${_gd}】使用`, value: 'gd' }
                ], self).then(function (choice) {
                    if (choice === 'gd') doUse(card, _gd);
                    else doUse(card, null, true);
                });
                return;
            }

            // 赋牌选牌名
            if (forceFuName) { doUse(card, forceFuName); return; }
            doUse(card, selectedEffectiveName || card.name);
          } catch (err) {
            // 关键：以前这里的异常被 setTimeout 吞掉 → 表现就是"点了没反应、牌还在手里"
            console.error('[useCard]', err);
            log('⚠ 出牌结算异常：' + (err && err.message ? err.message : err));
            if (io && typeof io.onError === 'function') { try { io.onError(err); } catch (e2) {} }
            animationLock = false;
            refreshUI();
          }
        }, 300);
    }

    // 判断某牌名在当前出牌阶段是否可用（简化）
    function canUseNameNow(self, name) {
        if (SHA_NAMES.includes(name)) return !shaUsedThisTurn || hasWeapon(self, '诸葛连弩');
        if (name === '酒') return !wineUsedThisTurn;
        return ['决斗','过河拆桥','顺手牵羊','无中生有','南蛮入侵','万箭齐发','桃园结义','火攻','五谷丰登','铁索连环','乐不思蜀','兵粮寸断','闪电','桃','借刀杀人'].includes(name);
    }

    function useZhangBa() {
        if (currentPhase !== '出牌阶段' || animationLock || pauseCount > 0) return;
        const self = players[currentPlayerIndex];
        if (!self.isHuman || !self.isAlive) return;
        if (!hasWeapon(self, '丈八蛇矛')) return;
        const options = self.hand.filter(c => canUseAsOriginal(self, c));
        if (options.length < 2) return;
        if (shaUsedThisTurn && !hasWeapon(self, '诸葛连弩')) { log('本回合已使用过杀'); return; }
        requestHumanMultiSelect(self, options, 2, '丈八蛇矛：请选择2张手牌当【杀】使用').then(sel => {
            if (!sel || sel.length !== 2) return;
            discardHandCards(self, sel, true);
            shaUsedThisTurn = true;
            log(`你发动丈八蛇矛，弃置2张手牌当杀`);
            const enemies = players.filter(p => p.id !== self.id && p.isAlive);
            if (enemies.length === 0) return;
            let nearest = null; let minD = Infinity;
            enemies.forEach(e => { const d = getDistance(self, e); if (d < minD && d <= getAttackRange(self)) { minD = d; nearest = e; } });
            if (!nearest) { log('没有攻击范围内的目标'); return; }
            const virtualSha = { name: '杀', suit: '', point: '', color: 'none', type: 'basic' };
            onCardUsed(self, false, virtualSha, [nearest.id]);
            resolveSha(self, nearest, virtualSha, true, false).then(() => { refreshUI(); });
        });
    }

    function confirmDiscard() {
        if (currentPhase !== '弃牌阶段') { log(`弃牌：当前不是弃牌阶段（${currentPhase}），忽略`); return; }
        if (pauseCount > 0) { log(`弃牌：引擎正在等待输入（pause=${pauseCount}），本次弃牌被忽略`); return; }
        const self = players[currentPlayerIndex];
        if (!self.isHuman || !self.isAlive) { log('弃牌：当前角色不是人类或已阵亡'); return; }
        if (isLuanFengTurn()) { log('鸾凤回合内禁止弃牌'); return; }
        const need = Math.max(0, countHandForLimit(self) - getHandLimit(self));
        if (discardSelectedCards.length !== need) { log(`需要选择 ${need} 张牌（已选 ${discardSelectedCards.length}）`); return; }
        if (discardSelectedCards.some(c => self.zhengBaiBanPoints && self.zhengBaiBanPoints.indexOf(c.point) !== -1)) {
            log('弃牌：本回合不能弃置这些点数的牌'); return;
        }
        const discardedCount = discardSelectedCards.length;
        discardSelectedCards.forEach(card => {
            const idx = self.hand.indexOf(card);
            if (idx !== -1) { self.hand.splice(idx, 1); discardPile.push(card); recordDiscard(self, card); onMagneticCardLeaveHand(self, card); onCardLeaveHand(self, card); }
        });
        log(`你弃置了 ${discardedCount} 张牌`);
        fengTianCheck(self, 'discard');   // 封天：首次弃牌
        discardSelectedCards = [];
        selectedHandCard = null;
        refreshUI();
        // 水戒（涛进）：弃牌阶段弃牌也会触发；等水戒结算完再进入结束阶段
        if (self.isAlive && hasSkill(self, 'taoJin') && discardedCount > 0) {
            daiweiShuiJieOnDiscard(self, discardedCount).then(() => enterEndPhase()).catch(() => enterEndPhase());
        } else {
            enterEndPhase();   // 统一入口：会先结算【风起】，再结束回合
        }
    }

    if (!ONLINE) {
        document.getElementById('btnEndPhase').addEventListener('click', () => {
            if (!gameStarted || pauseCount > 0) return;
            if (currentPhase === '弃牌阶段' && players[currentPlayerIndex]?.isHuman) {
                const p = players[currentPlayerIndex];
                const need = Math.max(0, countHandForLimit(p) - getHandLimit(p));
                if (need > 0 && discardSelectedCards.length < need) { alert(`还需选择 ${need - discardSelectedCards.length} 张牌弃置`); return; }
                // 需要弃牌时先走弃牌结算（否则点这个按钮会跳过弃牌），结算完再进结束阶段
                if (need > 0) { confirmDiscard(); return; }
            }
            advanceToNextPhase();
        });
        document.getElementById('btnUse').addEventListener('click', useSelectedCard);
        document.getElementById('btnDiscard').addEventListener('click', confirmDiscard);
        // 装备：【装备】按钮与联机 intent 共用同一实现（函数定义在模块作用域）
        document.getElementById('btnPlayEquip').addEventListener('click', playSelectedEquip);
        const _recastBtn = document.getElementById('btnRecast');
        if (_recastBtn) _recastBtn.addEventListener('click', function () {
            const self = players[currentPlayerIndex];
            if (!selectedHandCard || !self) return;
            recastCard(self, selectedHandCard);
        });

        document.getElementById('btnZhangBa').addEventListener('click', useZhangBa);
        document.getElementById('btnXingHun').addEventListener('click', xingHun);
        document.getElementById('btnZhiZhe').addEventListener('click', zhiZhe);
        document.getElementById('btnBoLie2').addEventListener('click', boLieSpendTwo);
        document.getElementById('btnJiJiao').addEventListener('click', jiJiao);
        if (document.getElementById('btnXiaoYao')) document.getElementById('btnXiaoYao').addEventListener('click', xiaoYao);
        if (document.getElementById('btnGeDing')) document.getElementById('btnGeDing').addEventListener('click', geDing);
        document.getElementById('btnRanLie').addEventListener('click', ranLie);
        document.getElementById('btnYanFeng').addEventListener('click', yanFeng);
        document.getElementById('btnJueYan').addEventListener('click', jueYan);
        document.getElementById('btnDuoWei').addEventListener('click', duoWei);
        document.getElementById('btnChuiFeng').addEventListener('click', chuiFeng);
        if (document.getElementById('btnYingBa')) document.getElementById('btnYingBa').addEventListener('click', yingBa);
        if (document.getElementById('btnHuiShi')) document.getElementById('btnHuiShi').addEventListener('click', huiShi);
        if (document.getElementById('btnHuiShi2')) document.getElementById('btnHuiShi2').addEventListener('click', huiShi2);
        if (document.getElementById('btnZuoXing')) document.getElementById('btnZuoXing').addEventListener('click', zuoXing);
        if (document.getElementById('btnZhengBai')) document.getElementById('btnZhengBai').addEventListener('click', zhengBaiActivateUI);
        if (document.getElementById('btnTaoJin')) document.getElementById('btnTaoJin').addEventListener('click', taoJinActivateUI);
        if (document.getElementById('btnYaoWu')) document.getElementById('btnYaoWu').addEventListener('click', yaoWuActivateUI);
        // 技能按钮点击时也在武将牌上闪一下（覆盖那些没有打印"发动"日志的技能）
        const _skillFlashBtnMap = {
            btnXingHun: '星魂', btnZhiZhe: '智哲', btnBoLie2: '搏烈', btnJiJiao: '极剿',
            btnXiaoYao: '逍遙', btnGeDing: '格定', btnRanLie: '燃烈', btnYanFeng: '炎锋',
            btnJueYan: '绝焰', btnDuoWei: '夺位', btnChuiFeng: '吹锋', btnYingBa: '英霸',
            btnHuiShi: '慧识', btnHuiShi2: '辉逝', btnZuoXing: '佐幸', btnZhengBai: '征拜', btnTaoJin: '涛进', btnYaoWu: '耀武'
        };
        Object.keys(_skillFlashBtnMap).forEach(id => {
            const b = document.getElementById(id);
            if (b) b.addEventListener('click', () => {
                const cur = players[currentPlayerIndex];
                if (cur) flashSkill(cur, _skillFlashBtnMap[id]);
            });
        });
        document.getElementById('btnCancelTarget').addEventListener('click', () => { if (pauseCount > 0) return; selectedTargetPlayer = null; selectedIronChainTargets = []; selectedHandCard = null; selectedEffectiveName = null; refreshUI(); });

        document.getElementById('inputMode').addEventListener('change', (e) => {
            gameMode = e.target.value;
            if (gameMode === 'pvp' || gameMode === 'ai') {
                document.getElementById('pveSettings').style.display = 'none';
                document.getElementById('pvpSettings').style.display = 'block';
                const p = document.querySelector('#pvpSettings p');
                if (p) p.textContent = gameMode === 'ai' ? '各 AI 的武将（两边都是 AI，自动对战）:' : '各玩家武将（同屏轮流操作）:';
                renderPvpGeneralSelectors();
            } else {
                document.getElementById('pveSettings').style.display = 'block';
                document.getElementById('pvpSettings').style.display = 'none';
            }
        });

        document.getElementById('btnStartGame').addEventListener('click', () => {
            if (gameMode === 'pvp' || gameMode === 'ai') {
                const count = Math.min(4, Math.max(2, parseInt(document.getElementById('inputPvpPlayerCount').value) || 2));
                renderPvpGeneralSelectors();   // 保证选择区与人数一致
                for (let i = 0; i < count; i++) { if (!pvpGenerals[i]) pvpGenerals[i] = '白板'; }
                initGame(count, '阵营一', 0, pvpGenerals[0] || '白板');
            } else {
                const count = parseInt(document.getElementById('inputPlayerCount').value) || 3;
                const identity = document.getElementById('inputMyIdentity').value;
                const seat = parseInt(document.getElementById('inputMySeat').value) || 0;
                const ge = document.querySelector('#generalSelector .general-option.selected');
                const general = ge ? ge.dataset.general : '白板';
                if (count < 2 || count > 4) { alert('人数必须在2-4之间'); return; }
                if (seat < 0 || seat >= count) { alert(`座位必须在0-${count-1}之间`); return; }
                initGame(count, identity, seat, general);
            }
        });
        const _btnAiSpeed = document.getElementById('btnAiSpeed');
        if (_btnAiSpeed) _btnAiSpeed.addEventListener('click', () => {
            const order = [1, 2, 4];
            const next = order[(order.indexOf(aiSpeedMultiplier) + 1) % order.length];
            setAiSpeed(next);
        });
        document.getElementById('btnRestart').addEventListener('click', () => { document.getElementById('setupModal').style.display = 'flex'; gameStarted = false; });
        // ===== 武将介绍：点开后列出所有武将的名字、图片和技能效果 =====
        function showGeneralGallery() {
            const old = document.getElementById('galleryModal');
            if (old) old.remove();
            const modal = document.createElement('div');
            modal.id = 'galleryModal';
            modal.className = 'gallery-modal';
            const typeCn = { basic: '基本牌', trick: '锦囊牌', equip: '装备牌' };
            let html = `<h2>武将介绍</h2><div class="gallery-grid">`;
            Object.keys(GENERALS).forEach(key => {
                const def = GENERALS[key];
                const _artUrl = def.art ? ((window.__EVO_ART__ && window.__EVO_ART__[def.art]) || encodeURI(def.art)) : '';
                const art = def.art ? `<img src="${_artUrl}" alt="${def.name}">` : `<div class="gallery-noart">暂无图片</div>`;
                const hpText = (def.startHp !== undefined && def.startHp !== def.hp)
                    ? `${def.startHp}/${isFinite(def.hp) ? def.hp : '∞'}`
                    : `${isFinite(def.hp) ? def.hp : '∞'}`;
                const skillsHtml = (def.skills || []).map(id => {
                    const s = SKILLS[id];
                    if (!s) return '';
                    const tags = (s.tags && s.tags.length) ? `<span class="g-tag">［${s.tags.join('·')}］</span>` : '';
                    return `<div class="gallery-skill"><b>${s.name}</b>${tags}：${s.desc || s.trigger || ''}</div>`;
                }).join('') || `<div class="gallery-skill">无技能</div>`;
                html += `<div class="gallery-card">
                    <div class="gallery-art">${art}</div>
                    <div class="gallery-name">${def.name}<span class="gallery-hp">${hpText}</span></div>
                    <div class="gallery-skills">${skillsHtml}</div>
                </div>`;
            });
            html += `</div>`;
            modal.innerHTML = html + `<div style="text-align:center; padding-bottom:30px;"><button class="btn" id="btnCloseGallery">关闭</button></div>`;
            document.body.appendChild(modal);
            document.getElementById('btnCloseGallery').onclick = () => modal.remove();
            modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
        }
        document.getElementById('btnGallery').addEventListener('click', showGeneralGallery);

        // 调试区（日志区）开关：默认关闭；展开后在左半屏以透明面板显示
        let debugVisible = false;
        function applyDebugVisible() {
            const app = document.getElementById('gameApp');
            if (app) {
                app.classList.toggle('debug-off', !debugVisible);
                app.classList.toggle('debug-on', debugVisible);
            }
            const btn = document.getElementById('btnToggleDebug');
            if (btn) btn.textContent = debugVisible ? '关闭调试区' : '开启调试区';
        }
        document.getElementById('btnToggleDebug').addEventListener('click', () => {
            debugVisible = !debugVisible;
            applyDebugVisible();
            if (typeof refreshUI === 'function') refreshUI();
        });
        applyDebugVisible();
        // 武将选项由武将表生成（含祭风卧龙），并挂上"技能 + 标签"提示
        renderPveGeneralSelector();
        applyGeneralTooltips(document);
        document.getElementById('inputPlayerCount').addEventListener('change', updateAIConfigUI);
        document.getElementById('inputMySeat').addEventListener('change', updateAIConfigUI);
        document.getElementById('inputPvpPlayerCount').addEventListener('change', renderPvpGeneralSelectors);
        updateAIConfigUI();
        renderPvpGeneralSelectors();
        document.getElementById('setupModal').style.display = 'flex';
        refreshUI();
    }


    // ==========================================================================
    //  【EvoEngine 外壳】联机改造第 1d 步：把引擎的"对外 API"收成一个命名空间，
    //  只做导出、不改内部逻辑（风险≈0）。server.js 可以直接照这份接口写。
    //
    //  能力边界（本步刻意保守）：
    //    ✓ initGame / snapshotFor / on（事件订阅）/ actIntent 的少量基础动作
    //    ✗ 待接入：respond（回答 ask）、多目标选择、濒死应答
    //  未实现的 intent 一律返回 {ok:false, code:'NOT_IMPLEMENTED'}，不会静默失败。
    // ==========================================================================
    (function exposeEngine() {
        const API_VERSION = '1.0.0-shell';
        const listeners = [];
        const rawEmit = io.emit.bind(io);
        let revision = 0;

        io.emit = function (evt) {
            rawEmit(evt);
            if (evt && evt.t && evt.t !== 'log') revision++;
            listeners.forEach(fn => { try { fn(evt); } catch (e) { console.error('engine listener error', e); } });
        };

        function snapshotFor(viewerSeat) {
            const revealAll = viewerSeat === null || viewerSeat === undefined;
            return {
                v: API_VERSION,
                revision: revision,
                started: gameStarted,
                phase: currentPhase,
                currentSeat: currentPlayerIndex,
                round: roundCounter,
                turn: turnCounter,
                deckCount: deckPile.length,
                // 本回合进入弃牌堆的牌（左侧统计面板 / 神杀·神味都用它）
                discardLog: {
                    names: Object.assign({}, discardLogThisTurn.names || {}),
                    suits: Object.assign({}, discardLogThisTurn.suits || {})
                },
                discardCount: discardPile.length,
                players: players.map(p => ({
                    seat: p.id,
                    name: p.name,
                    general: p.general,
                    hp: p.hp,
                    maxHp: p.maxHp,
                    alive: p.isAlive,
                    isHuman: p.isHuman,
                    skills: (p.skills || []).slice(),
                    handCount: p.hand.length,
                    hand: (revealAll || (viewerSeat !== null && viewerSeat !== undefined && p.id === viewerSeat))
                        ? p.hand.map(c => ({
                            uid: c.uid, name: c.name, suit: c.suit, point: c.point, type: c.type,
                            color: c.color, magnetic: !!c.magnetic, isFu: !!c.isFu, fu: c.fu || null,
                            locked: !!(p.prepareHandCards && p.prepareHandCards.indexOf(c) !== -1)
                        }))
                        : null,
                    // 牌桌上看得见的状态（磁/铁索/酒/翻面/各种计数器），联机渲染要用
                    chained: chainedPlayers.has(p.id),
                    flags: (function () {
                        const F = ['wineBuff', 'flipped', 'flipCount', 'panXingState', 'lieCharge', 'jiJiaoTotal',
                            'qingSongDisabled', 'longTengState', 'weiShuiMarks', 'touSongState', 'touSongLastType',
                            'shenHeState', 'shenTiLast', 'xianTuPlayers', 'ziJinMark', 'junTuBonus', 'junTuSubOff',
                            'wangSeDisabled', 'wangSeTransferId', 'quanKongTypes', 'quanKongDisabled', 'cancelNext',
                            'forbidTypes', 'hasHuiTian', 'starCount', 'maxHpLock', 'skillVoidTurn', 'disabledSkills',
                            'shenDuoFrom', 'tuiBeiUsed', 'duoWeiUsedThisTurn', 'chuiFengUsed', 'gainedNames', 'tianYiReady',
                            'cardsUsedCount', 'wenlanCount', 'hpLossAccum', 'qingShiNames', 'qingShiDisabled',
                            'usedXianShen', 'skipTurnOnce', 'shenZhanUsedTurn', 'yinYang', 'kunYuCount', 'shenHeSuits',
                            'damagedThisTurn', 'jiJiaoUsedThisTurn', 'usedRanLie', 'usedYanFeng', 'usedJueYan', 'shabaoCount', 'extraShaThisTurn', 'usedXiaoYaoThisTurn', 'armor', 'geDingName', 'usedShangShi', 'geDingUsedThisTurn',
                            'zhengBaiBanPoints', 'zhengBaiDistFrom', 'zhengBaiDistTurn', 'zhengBaiDistCount', 'taoJinUsedThisTurn', 'taoJinFreeResponses', 'taoJinShield', 'attackRangeBonus', 'handLimitPenaltyNext', 'handLimitPenaltyThisTurn', 'lanShiRecord', 'lanShiCount', 'lanShiRecTurn'];
                        const out = {};
                        F.forEach(k => { if (p[k] !== undefined) out[k] = p[k]; });
                        return out;
                    })(),
                    equip: ['weapon', 'armor', 'jia1', 'jian1']
                        .map(s => (p.equipment && p.equipment[s]) ? { slot: s, name: p.equipment[s].name, uid: p.equipment[s].uid } : null)
                        .filter(Boolean),
                    judge: (p.judgeArea || []).map(c => ({ uid: c.uid, name: c.name, suit: c.suit, point: c.point })),
                    judgeCount: (p.judgeArea || []).length
                }))
            };
        }

        function cardOf(uid) {
            const c = findCardByUid(uid);
            const cur = players[currentPlayerIndex];
            if (!c || !cur || cur.hand.indexOf(c) === -1) return null;
            return c;
        }

        function actIntent(seat, intent) {
            if (!gameStarted) return { ok: false, code: 'NOT_STARTED' };
            if (seat !== currentPlayerIndex) return { ok: false, code: 'NOT_YOUR_TURN' };
            const cur = players[currentPlayerIndex];
            if (!cur || !cur.isAlive) return { ok: false, code: 'DEAD' };
            if (pauseCount > 0) return { ok: false, code: 'ILLEGAL', msg: '引擎正在等待输入' };
            intent = intent || {};
            try {
                switch (intent.kind) {
                    case 'endPhase': {
                        // 只有"出牌阶段/弃牌阶段"才是玩家主动结束；
                        // 准备/判定/摸牌是引擎自动流转的，玩家再点会双重推进（跳过一个回合）
                        // 只拦"联机客户端"的重复点（单机/headless 允许快进自动阶段）
                        if (ONLINE && currentPhase !== '出牌阶段' && currentPhase !== '弃牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前是「' + currentPhase + '」，不需要你结束' };
                        }
                        // 和顶部按钮同一套逻辑，但不依赖 DOM 点击（Node 里也能跑）
                        if (currentPhase === '弃牌阶段') {
                            const need = Math.max(0, countHandForLimit(cur) - getHandLimit(cur));
                            if (need > 0) { confirmDiscard(); return { ok: true }; }
                        }
                        advanceToNextPhase();
                        return { ok: true };
                    }
                    case 'playCard': {
                        if (currentPhase !== '出牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前阶段是「' + currentPhase + '」，不能出牌' };
                        }
                        const card = cardOf(intent.uid);
                        if (!card) return { ok: false, code: 'CARD_NOT_IN_HAND' };
                        // 目标：支持单目标 targetSeat 与多目标 targetSeats（铁索连环）
                        let seats = [];
                        if (Array.isArray(intent.targetSeats)) seats = intent.targetSeats.slice();
                        else if (intent.targetSeat !== undefined && intent.targetSeat !== null) seats = [intent.targetSeat];
                        seats = seats.filter(n => typeof n === 'number' && players[n]);
                        selectedHandCard = card;
                        // ★ 必须重置"有效牌名"：否则会沿用上一张牌的名字
                        //   （上一张是【杀】，这张【顺手牵羊】就会被当成杀 → 要求出闪 + 打伤害）
                        // 【格定】：非红桃 → 强制当作展示的牌使用；红桃 → 交给 useSelectedCard 询问
                        const _gdName = cur && cur.geDingName;
                        if (_gdName && _gdName !== card.name && card.suit !== '♥') {
                            selectedEffectiveName = _gdName;
                        } else {
                            selectedEffectiveName = card.name;
                        }
                        selectedTargetPlayer = seats.length ? seats[0] : null;
                        // 只有铁索牌才把目标写进铁索列表，否则会干扰普通牌的结算
                        const _isChain = (card.name === '铁索连环') || isVirtualCard(cur, card);
                        selectedIronChainTargets = _isChain ? seats.slice() : [];
                        var _bail = useSelectedCard();
                        if (_bail) return { ok: false, code: 'ILLEGAL', msg: _bail };
                        return { ok: true };
                    }
                    case 'recast': {
                        if (currentPhase !== '出牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前阶段是「' + currentPhase + '」，不能重铸' };
                        }
                        const card = cardOf(intent.uid);
                        if (!card) return { ok: false, code: 'CARD_NOT_IN_HAND' };
                        if (!isRecastable(cur, card)) return { ok: false, code: 'ILLEGAL', msg: '只有【铁索连环】（含视为铁索的锁定牌）可以重铸' };
                        recastCard(cur, card);
                        return { ok: true };
                    }
                    case 'playEquip': {
                        if (currentPhase !== '出牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前阶段是「' + currentPhase + '」，不能装备' };
                        }
                        const card = cardOf(intent.uid);
                        if (!card) return { ok: false, code: 'CARD_NOT_IN_HAND' };
                        if (card.type !== 'equip') return { ok: false, code: 'ILLEGAL', msg: '这张牌不是装备' };
                        selectedHandCard = card;
                        playSelectedEquip();
                        return { ok: true };
                    }
                    case 'discard': {
                        if (currentPhase !== '弃牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前阶段是「' + currentPhase + '」，不能弃牌' };
                        }
                        const uids = intent.uids || [];
                        const cards = uids.map(u => cur.hand.find(c => c.uid === u)).filter(Boolean);
                        if (cards.length !== uids.length) return { ok: false, code: 'CARD_NOT_IN_HAND' };
                        if (cards.some(c => cur.zhengBaiBanPoints && cur.zhengBaiBanPoints.indexOf(c.point) !== -1)) {
                            return { ok: false, code: 'BANNED_POINT', msg: '本回合不能弃置该点数的牌' };
                        }
                        const need = Math.max(0, countHandForLimit(cur) - getHandLimit(cur));
                        if (cards.length !== need) return { ok: false, code: 'WRONG_COUNT', need: need };
                        discardSelectedCards = cards;
                        confirmDiscard();
                        return { ok: true };
                    }
                    case 'activateSkill': {
                        if (currentPhase !== '出牌阶段') {
                            return { ok: false, code: 'ILLEGAL', msg: '当前阶段是「' + currentPhase + '」，不能发动主动技' };
                        }
                        const fns = {
                            xingHun: xingHun, zhiZhe: zhiZhe, jiJiao: jiJiao,
                            boLieSpendTwo: boLieSpendTwo, duoWei: duoWei, chuiFeng: chuiFeng,
                            ranLie: ranLie, yanFeng: yanFeng, jueYan: jueYan, xiaoYao: xiaoYao, geDing: geDing,
                            // 戴维：无参数时走界面流程；传 uids/choices 时走 API
                            zhengBai: function (i) {
                                if (i && Array.isArray(i.uids)) return daiweiZhengBai(i.uids, i.targetSeat);
                                zhengBaiActivateUI(); return { ok: true, pending: true };
                            },
                            taoJin: function (i) {
                                if (i && Array.isArray(i.choices)) return daiweiTaoJin(i.choices);
                                taoJinActivateUI(); return { ok: true, pending: true };
                            },
                            yaoWu: function () {
                                yaoWuActivateUI(); return { ok: true, pending: true };
                            }
                        };
                        const fn = fns[intent.skillId];
                        if (!fn) return { ok: false, code: 'UNKNOWN_SKILL' };
                        const r = fn(intent);
                        if (r && typeof r === 'object' && r.ok !== undefined) return r;
                        return { ok: true };
                    }
                    case 'concede': {
                        cur.isAlive = false; cur.hp = 0;
                        log(`${cur.name} 认输`);
                        refreshUI();
                        return { ok: true };
                    }
                    default:
                        return { ok: false, code: 'NOT_IMPLEMENTED', kind: intent.kind };
                }
            } catch (e) {
                console.error('[actIntent] 异常', e);
                return { ok: false, code: 'ILLEGAL', msg: String(e && e.message || e) };
            }
        }

        window.EvoEngine = {
            version: API_VERSION,
            initGame: function (playerCount, identity, seat, general) { return initGame(playerCount, identity, seat, general); },
            actIntent: actIntent,
            // 戴维技能 API（无操作界面，直接调用）：daiwei.zhengBai(uids, targetSeat) / daiwei.taoJin(choices)
            daiwei: {
                zhengBai: daiweiZhengBai,
                taoJin: daiweiTaoJin,
                shuiJieOnDiscard: function (seat, count) { return daiweiShuiJieOnDiscard(players[seat], count); }
            },
            snapshotFor: snapshotFor,
            on: function (fn) {
                if (typeof fn !== 'function') return function () {};
                listeners.push(fn);
                return function () { const i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); };
            },
            io: io,
            // 服务端（headless）用的控制面：切模式 / 指定武将 / 直接读状态
            _internal: {
                setGameMode: function (m) { gameMode = (m === 'pvp' || m === 'ai') ? m : 'pve'; },
                // 单挑测试：快速后台模拟开关 / 单挑终局规则 / 随机源设置
                setFastSim: function (on) { fastSimMode = !!on; if (!fastSimMode) { _fastQueue.length = 0; _fastRunning = false; } return fastSimMode; },
                setSoloEndRule: function (on) { soloEndRule = !!on; return soloEndRule; },
                setRng: function (fn) { io.rng = (typeof fn === 'function') ? fn : Math.random; },
                clearFastQueue: function () { _fastQueue.length = 0; _fastRunning = false; },
                getGameMode: function () { return gameMode; },
                setPvpGenerals: function (arr) { pvpGenerals = Array.isArray(arr) ? arr.slice() : []; },
                getPvpGenerals: function () { return pvpGenerals.slice(); },
                isGameStarted: function () { return gameStarted; },
                isPaused: function () { return pauseCount > 0; },
                isAnimationLocked: function () { return !!animationLock; },
                getPauseCount: function () { return pauseCount; },
                // 暂停/恢复：ask 期间必须暂停，否则排队的 gameSetTimeout 会抢跑
                pause: function () { pauseGame(); },
                resume: function () { resumeGame(); },
                // 兜底：把暂停计数清零并立刻跑完排队回调（看门狗用）
                forceResumeAll: function () {
                    const q = pausedCallbacks.slice();
                    pausedCallbacks = [];
                    pauseCount = 0;
                    q.forEach(item => { try { setTimeout(item.fn, 0); } catch (e) {} });
                    try { updateActionButtons(); } catch (e) {}
                },
                clearAnimationLock: function () { animationLock = false; },
                // 一行状态摘要（服务端看门狗打点用）
                statusLine: function () {
                    const cur = players[currentPlayerIndex];
                    let need = '?', limit = '?';
                    try { if (cur) { limit = getHandLimit(cur); need = Math.max(0, countHandForLimit(cur) - limit); } } catch (e) {}
                    return 'phase=' + currentPhase + ' seat=' + currentPlayerIndex +
                        ' round=' + roundCounter + ' turn=' + turnCounter +
                        ' pause=' + pauseCount + ' lock=' + !!animationLock +
                        ' started=' + gameStarted +
                        ' hand=' + (cur ? cur.hand.length : '?') +
                        ' limit=' + limit + ' need=' + need +
                        ' deck=' + deckPile.length + ' discard=' + discardPile.length;
                },
                // 弃牌需求（client 渲染弃牌 UI 用）
                needDiscard: function () {
                    const cur = players[currentPlayerIndex];
                    if (!cur) return { need: 0, limit: 0, hand: 0 };
                    const limit = getHandLimit(cur);
                    return { need: Math.max(0, countHandForLimit(cur) - limit), limit: limit, hand: cur.hand.length };
                },
                // 强制推进阶段（阶段机卡住时由看门狗调用；出牌阶段不会用它）
                forceAdvance: function () {
                    try { advanceToNextPhase(); return { ok: true, phase: currentPhase }; }
                    catch (e) {
                        console.error('[engine] 强制推进阶段抛错:', e);
                        return { ok: false, msg: String(e && e.stack || e) };
                    }
                },
                // 濒死弹窗闸门（ask 接管时也要打开，避免其它 ask 并发）
                openDyingGate: function () { dyingModalActive = true; },
                closeDyingGate: function () { try { endDyingModal(); } catch (e) { dyingModalActive = false; } }
            },
            // ── 联机模式：把服务端快照灌进引擎状态，复用单机版那套渲染 ──
            _render: {
                setMySeat: function (seat) { mySeatOnline = seat; },
                appendLog: function (text) { try { writeLog(text); } catch (e) {} },
                // 最近若干条游戏日志（诊断用：可以看到引擎"为什么没打中"）
                logTail: function (n) {
                    try {
                        var d = document.getElementById('logArea');
                        if (!d) return '';
                        var kids = d.children || [];
                        var arr = Array.prototype.slice.call(kids, Math.max(0, kids.length - (n || 30)));
                        return arr.map(function (x) { return (x.textContent || '').replace(/^•\s*/, ''); }).join(' | ');
                    } catch (e) { return ''; }
                },
                refreshButtons: function () { try { updateActionButtons(); } catch (e) {} },
                // 只按现有（权威）状态重画一遍，绝不灌快照
                // —— P2P 房主必须用这个：它自己就是权威，applySnapshot 会把真牌换成占位牌
                refreshView: function () { try { refreshUI(); } catch (e) { console.error('[refreshView]', e); } },
                setUiLocked: function (v) { uiLocked = !!v; try { updateActionButtons(); } catch (e) {} },
                // 联机：服务端事件 → 本地特效
                playDamageFx: function (seat, damageType, fx) {
                    const t = players[seat];
                    if (!t) return;
                    try { if (fx === 'white') playShenXuanFx(t); else playDamageFx(t, damageType || 'normal'); } catch (e) {}
                },
                playJudgeFx: function (card) {
                    try { showJudgeCardFx(card); } catch (e) {}
                },
                playReviveFx: function (seat, card) {
                    const t = players[seat];
                    try {
                        if (card) showCardExplodeFx(card, t);
                        if (t) showParticles(t, 'fire');
                    } catch (e) {}
                },
                playCardUsedFx: function (seat, uid, name) {
                    const p = players[seat];
                    if (!p) return;
                    try { showProjectile(p, p, name || ''); } catch (e) {}
                },
                playSkillFlash: function (seat, label) {
                    try { playSkillFlash(seat, label); } catch (e) {}
                },
                // 联机模式读取"玩家在单机版界面里点出来的选择"
                getSelection: function () {
                    const _curSel = players[currentPlayerIndex] || null;
                    return {
                        handUid: selectedHandCard ? selectedHandCard.uid : null,
                        handName: selectedHandCard ? selectedHandCard.name : null,
                        handSuit: selectedHandCard ? (selectedHandCard.suit || '') : '',
                        // 格定：本回合展示的牌名（非红桃牌会强制当它用）
                        geDingName: (_curSel && _curSel.geDingName) || null,
                        handType: selectedHandCard ? selectedHandCard.type : null,
                        targetSeat: (selectedTargetPlayer === null || selectedTargetPlayer === undefined) ? null : selectedTargetPlayer,
                        ironTargets: (selectedIronChainTargets || []).slice(),
                        discardUids: (discardSelectedCards || []).map(c => c.uid)
                    };
                },
                __selectForTest: function (card) { selectedHandCard = card; selectedEffectiveName = card ? card.name : null; },
                clearSelection: function () {
                    // 结算进行中（animationLock）绝不能清：actIntent 刚写进去的"目标"
                    // 正是 300ms 后 doUseNow 要用的，清掉就会变成"牌用了但没效果"
                    if (animationLock) return;
                    selectedHandCard = null; selectedTargetPlayer = null;
                    selectedIronChainTargets = []; discardSelectedCards = [];
                    try { refreshUI(); } catch (e) {}
                },
                applySnapshot: function (snap) {
                    if (!snap || !snap.players) return;
                    if (typeof snap.you === 'number') mySeatOnline = snap.you;
                    // ★ 必须把"轮到谁 / 什么阶段"写回本地引擎：
                    //   否则客户端永远停在初始的 准备阶段@0 → 出牌/装备按钮全灰、
                    //   点玩家卡也认不出目标是轮到的玩家（表现为"点了没效果"）
                    // ★ gameStarted 必须同步：updateActionButtons / handleCardClick 都靠它判断
                    //   （客户端不跑 initGame，所以永远 false → 按钮全灰、点牌被忽略）
                    gameStarted = !!snap.started;
                    if (typeof snap.currentSeat === 'number') currentPlayerIndex = snap.currentSeat;
                    if (typeof snap.phase === 'string') currentPhase = snap.phase;
                    if (typeof snap.round === 'number') roundCounter = snap.round;
                    if (typeof snap.turn === 'number') turnCounter = snap.turn;
                    // 内容签名：没变化就跳过重渲染（否则每秒重建 DOM，选中高亮会闪）
                    const sig = [
                        snap.phase, snap.currentSeat, snap.deckCount, snap.discardCount, snap.needDiscard,
                        (snap.players || []).map(p => [
                            p.seat, p.hp, p.maxHp, p.alive, p.handCount, p.judgeCount,
                            (p.equip || []).map(e => e.slot + ':' + e.uid).join(','),
                            (p.hand || []).map(c => c.uid + (c.locked ? 'L' : '')).join(','),
                            p.chained ? 'C' : ''
                        ].join('|')).join(';')
                    ].join('/');
                    if (sig === lastSnapSig) { try { if (ONLINE) refreshActionButtonsOnly(); } catch (e) {} return; }
                    lastSnapSig = sig;
                    gameMode = 'pvp';   // 每个座位都显示手牌区（别人的显示牌背）
                    // 玩家
                    players = snap.players.map(p => {
                        const hand = (Array.isArray(p.hand))
                            ? p.hand.map(c => ({ uid: c.uid, name: c.name, suit: c.suit, point: c.point, type: c.type, color: (c.suit === '♥' || c.suit === '♦') ? 'red' : 'black', magnetic: !!c.magnetic, isFu: !!c.isFu, fu: c.fu || null, locked: !!c.locked, _luanLocked: !!c.locked }))
                            : null;
                        const isMe = (typeof mySeatOnline === 'number' && p.seat === mySeatOnline);
                        const hydrated = {
                            id: p.seat,
                            name: p.name,
                            general: p.general,
                            identity: '阵营' + (p.seat + 1),
                            hp: p.hp,
                            maxHp: p.maxHp,
                            skills: (p.skills || []).slice(),
                            hand: hand || Array.from({ length: p.handCount || 0 }, (_, i) => ({ uid: 'hidden-' + p.seat + '-' + i, name: '', suit: '', point: '', type: 'hidden', _hidden: true, color: 'black' })),
                            _handHidden: !isMe && !hand,
                            equipment: (function () {
                                const eq = { weapon: null, armor: null, jia1: null, jian1: null, treasure: null };
                                (p.equip || []).forEach(e => { if (e && eq.hasOwnProperty(e.slot)) eq[e.slot] = { uid: e.uid, name: e.name, suit: '', point: '', type: 'equip', subType: e.slot }; });
                                return eq;
                            })(),
                            judgeArea: (p.judge || []).map(c => ({ uid: c.uid, name: c.name, suit: c.suit, point: c.point, type: 'judge' })),
                            isHuman: true,
                            isAlive: !!p.alive,
                            discardSuitRecord: [], prepareHandCards: [], yinYang: '阳', kunYuCount: 0, wineBuff: false,
                            cardsUsedCount: 0, dyingCount: 0, starCount: 0, maxHpLock: null
                        };
                        // 服务端下发的可见状态（磁/酒/翻面/计数器/鸾锁…）
                        if (p.flags) Object.keys(p.flags).forEach(k => { hydrated[k] = p.flags[k]; });
                        if (hand) {
                            hydrated.prepareHandCards = hand.filter(c => c.locked).map(c => c);   // 鸾锁：锁定牌
                            hand.forEach(c => { if (c.locked) c._luanLocked = true; });
                        }
                        return hydrated;
                    });
                    // 铁索（横置）状态：服务端权威
                    chainedPlayers = new Set((snap.players || []).filter(p => p.chained).map(p => p.seat));

                    // 选中的是"对象"，但快照每次都会重建对象 → 按 uid 重新绑定，
                    // 否则手牌高亮会"闪一下就灭"、弃牌选择也会丢。
                    const allCards = [];
                    players.forEach(pp => { (pp.hand || []).forEach(c => allCards.push(c)); });
                    if (selectedHandCard) {
                        const uid = selectedHandCard.uid;
                        selectedHandCard = allCards.find(c => c.uid === uid) || null;
                        if (!selectedHandCard) selectedEffectiveName = null;
                        else if (!isCardVirtualIronChain(players[mySeatOnline === null ? 0 : mySeatOnline], selectedHandCard)) {
                            // 保留原有效牌名
                        }
                    }
                    if (discardSelectedCards && discardSelectedCards.length) {
                        const uids = discardSelectedCards.map(c => c && c.uid);
                        discardSelectedCards = allCards.filter(c => uids.indexOf(c.uid) !== -1);
                    }
                    // 全局状态
                    currentPhase = snap.phase || '准备阶段';
                    currentPlayerIndex = (typeof snap.currentSeat === 'number') ? snap.currentSeat : 0;
                    roundCounter = snap.round || 0;
                    turnCounter = snap.turn || 0;
                    gameStarted = !!snap.started;
                    deckCount = snap.deckCount || 0;
                    discardCount = snap.discardCount || 0;
                    onlineNeedDiscard = (typeof snap.needDiscard === 'number') ? snap.needDiscard : 0;
                    if (snap.discardLog) {
                        discardLogThisTurn = {
                            names: Object.assign({}, snap.discardLog.names || {}),
                            suits: Object.assign({}, snap.discardLog.suits || {})
                        };
                    }
                    try { refreshUI(); } catch (e) { console.error('[online render]', e); }
                }
            },
            _internals: {
                quanKongDiscardBonus: quanKongDiscardBonus,
                startExtraTurnFor: startExtraTurnFor,
                useCardAsPlayer: useCardAsPlayer,
                useVirtualTrick: useVirtualTrick,
                geDing: geDing,
                shabaoRevive: shabaoRevive,
                zhiJianTrigger: zhiJianTrigger,
                canUseAsOriginal: canUseAsOriginal,
                applyDamage: applyDamage,
                lightningJudgeFor: lightningJudgeFor,
                xiaoYaoExtraTurnHook: xiaoYaoExtraTurnHook,
                get pendingExtraTurnPlayer() { return pendingExtraTurnPlayer; },
                get chained() { return Array.from(chainedPlayers); },
                get players() { return players; },
                get deck() { return deckPile; },
                get discard() { return discardPile; },
                get phase() { return currentPhase; },
                get currentSeat() { return currentPlayerIndex; }
            }
        };
        log('引擎外壳已就绪：window.EvoEngine');
    })();
})();

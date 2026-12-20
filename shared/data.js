/* ===== shared/data.js ===== */
// ==========================================================================
//  shared/data.js —— 纯数据表（零 DOM、零副作用），前后端共用
//
//  与 evosha.html 里的原表完全一致，只是把 `apis: { ... }` 去掉了：
//  - `apis` 从未被任何代码读取（全项目 0 处引用），实现函数都写死在
//    engine 的打点里（如 onCardUsed 直接调 qingSongOnCardUsed）。
//  - 因此移除 apis 不改变任何行为，但让本文件可以脱离 engine 单独加载。
//
//  加载顺序（在 evosha.html 顶部）：
//    <script src="shared/rng.js"><\/script>
//    <script src="shared/data.js"><\/script>
//    ...主脚本...
// ==========================================================================
(function (root) {
  'use strict';

  // ========================================================================
  //  【技能表】唯一数据源：技能名、所属武将、触发时机、标签
  //  标签：锁定技 / 转换技 / 限定技 / 持恒技 / 连招技
  // ========================================================================
  var SKILLS = {
    luanSuo:       { name: '鸾锁', general: '鸾凤',     trigger: '准备阶段', tags: ['锁定技'] },
    fengLiao:      { name: '凤燎', general: '鸾凤',     trigger: '使用仅指定1个目标的牌', tags: ['锁定技', '转换技'] },
    kunYu:         { name: '鹍浴', general: '鸾凤',     trigger: '阵亡时', tags: ['锁定技'] },
    tieSuo:        { name: '鸾索（虚拟铁索）', general: '鸾凤', trigger: '被锁定的手牌' },
    forbidDiscard: { name: '禁弃', general: '鸾凤',     trigger: '弃牌阶段/全场弃牌' },

    kuangCi:       { name: '狂磁', general: '乐白易川', trigger: '开局 / 磁牌离开手牌区', tags: ['锁定技'] },
    huanWu:        { name: '奂舞', general: '乐白易川', trigger: '连续两次用牌命中条件' },

    xingHun:       { name: '星魂', general: '姜小弟',   trigger: '出牌阶段限一次' },
    tianTao:       { name: '天涛', general: '姜小弟',   trigger: '回合结束时', tags: ['锁定技'] },
    shenPei:       { name: '神霈', general: '姜小弟',   trigger: '濒死时', tags: ['限定技'] },
    huiTian:       { name: '回天', general: '姜小弟',   trigger: '他人回合结束时' },

    fu:            { name: '赋',   general: '乐曹植',   trigger: '开局标记 / 出牌' },
    wenLan:        { name: '文澜', general: '乐曹植',   trigger: '每使用两张牌', tags: ['锁定技'] },

    feiHua:        { name: '飞花', general: '小白',     trigger: '开局 / 准备阶段' },
    wanYe:         { name: '万叶', general: '小白',     trigger: '被其他角色指定为目标', tags: ['持恒技'] },
    zhu:           { name: '竹',   general: '小白',     trigger: '使用牌后（判定区有竹）' },
    zhuLimit:      { name: '竹·手牌上限', general: '小白', trigger: '计算手牌上限时' },
    cuiZhuJian:    { name: '翠竹剑', general: '小白',   trigger: '装备效果' },

    rangXing:      { name: '禳星', general: '祭风卧龙', trigger: '游戏开始时 / 累计扣减7点体力', tags: ['锁定技'] },
    yueYin:        { name: '月隐', general: '祭风卧龙', trigger: '失去星时', tags: ['锁定技'] },
    fengQi:        { name: '风起', general: '祭风卧龙', trigger: '准备阶段 / 结束阶段' },

    jinCui:        { name: '尽瘁', general: '武诸葛',   trigger: '游戏开始时 / 准备阶段', tags: ['锁定技'] },
    shabao:        { name: '沙包', general: '阴间阶梯', trigger: '当你死亡时', tags: ['持恒技'] },
    zhiJian:       { name: '质检', general: '阴间阶梯', trigger: '准备阶段 / 结束阶段：摸X张、出杀次数+X（X=沙包触发次数）' },
    ziWen:         { name: '自問', general: '天林梅', trigger: '准备阶段 / 结束阶段（推心置腹）' },
    geDing:        { name: '格定', general: '天林梅', trigger: '出牌阶段 / 结束阶段：展示一张牌，手牌都当它使用' },
    shangShi:      { name: '上施', general: '天林梅', trigger: '每局第一次令角色进入濒死', tags: ['锁定技'] },
    xiaoYao:       { name: '逍遙', general: '令', trigger: '出牌阶段限一次（换座位 / 额外回合）' },
    zuiMeng:       { name: '醉夢', general: '令', trigger: '每轮限一次：其他角色出牌阶段开始时' },
    hanMo:         { name: '酣墨', general: '令', trigger: '使用【酒】时（含虚拟酒）' },
    tianDu:        { name: '天妒', general: '传说郭嘉', trigger: '准备阶段 / 判定后 / 有一名角色一次获得≥3张牌' },
    yiJi:          { name: '遗计', general: '传说郭嘉', trigger: '结束阶段 / 受到伤害后' },
    qingShi:       { name: '情势', general: '武诸葛',   trigger: '出牌阶段使用牌时（每种牌名每回合限一次）' },
    zhiZhe:        { name: '智哲', general: '武诸葛',   trigger: '出牌阶段（限定技）', tags: ['限定技'] },

    guangYong:     { name: '犷勇', general: '威董卓',   trigger: '使用牌指定目标后', tags: ['锁定技'] },
    juChui:        { name: '据陲', general: '威董卓',   trigger: '装备牌之后使用锦囊牌（连招）', tags: ['连招技'] },

    wangSe:        { name: '望色', general: '409',      trigger: '唯一目标指向时', tags: ['锁定技'] },
    quanKong:      { name: '權空', general: '409',      trigger: '使用/打出牌结算后，类别与上一张不同（看3张，{将此牌插于其中任意位置}；牌名本回合获得过则弃置，每弃置2张摸1张）', tags: ['锁定技'] },
    ziJin:         { name: '子衿', general: '409',      trigger: '准备阶段（其他角色可献图；{立约对象不献图则对其无次数/距离限制}）' },
    junTu:         { name: '君途', general: '409',      trigger: '望色与權空都失效后（立即手牌上限+2；下回合删花括号效果）' },

    kuangHua:      { name: '狂化', general: '程浩志',   trigger: '开局跳过前位角色 / 距离1的角色结束阶段 / 决斗伤害 / 受伤', tags: ['锁定技'] },
    shuJue:        { name: '鼠掘', general: '程浩志',   trigger: '出牌阶段指定目标 / 出牌阶段结束', tags: ['锁定技'] },
    xianShen:      { name: '献身', general: '程浩志',   trigger: '其他角色的准备阶段（翻面次数≥3，限定技）', tags: ['限定技'] },

    panXing:       { name: '判行', general: 'zzk',      trigger: '每回合结束阶段（三转换技：阳/阴/乾）', tags: ['转换技'] },
    mingHong:      { name: '明洪', general: 'zzk',      trigger: '因判行受到伤害/摸牌/进行回合后', tags: ['锁定技'] },
    boLie:         { name: '搏烈', general: 'zzk',      trigger: '蓄力技（2/2）：结束阶段蓄力；消耗1点（他人用牌时）/ 消耗2点（出牌阶段，不失去体力）', tags: ['持恒技'] },

    longTeng:      { name: '龙腾', general: '陈中江',   trigger: '每个准备阶段（含其他角色的准备阶段）：摸牌直到手牌出现相同点数', tags: ['锁定技'] },
    qingSong:      { name: '清颂', general: '陈中江',   trigger: '指定唯一目标时', tags: ['锁定技'] },
    jiJiao:        { name: '极剿', general: '陈中江',   trigger: '主动：出牌阶段把一张牌当无距离/次数的【杀】（每回合限一次）／被动：需要出【闪】时询问是否当【闪】打出（弃使用者两张牌）' },
    mingDang:      { name: '明荡', general: '陈中江',   trigger: '极剿次数为奇数且清颂失效时', tags: ['锁定技'] },

    zhanYue:       { name: '斩月', general: 'sp神关羽', trigger: '使用【杀】指定唯一目标时（结算前询问）' },
    fengTian:      { name: '封天', general: 'sp神关羽', trigger: '其他角色的回合开始时' },

    chouZhi:       { name: '仇志', general: '妖沈烬',   trigger: '准备阶段获得三个使命技 / 结束阶段失去它们并受火焰伤害 / 造成或受到火焰伤害时每点摸一张牌', tags: ['持恒技'] },
    ranLie:        { name: '燃烈', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）：目标弃任意张，你摸其手牌数张再弃三张；成功：三张花色均不同 → 1点火焰伤害并摸两张' },
    yanFeng:       { name: '炎锋', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）：互相对对方使用同一牌名；成功：令任意名角色横置，再对任意名造成1点火焰伤害' },
    jueYan:        { name: '绝焰', general: '妖沈烬',   trigger: '出牌阶段限一次（使命技）' },

    tuiBei:        { name: '推碑', general: '狸逝冥',   trigger: '一名角色的回合开始前（限定技）：弃两张颜色不同的牌并跳过其回合', tags: ['限定技'] },
    weiShui:       { name: '渭水', general: '狸逝冥',   trigger: '受到有来源伤害且手牌≥2时（锁定技）：给伤害者2张牌免除伤害并获得标记', tags: ['锁定技'] },
    duoWei:        { name: '夺位', general: '狸逝冥',   trigger: '出牌阶段：令一名角色获得"渭水"并对其造成1点伤害' },

    chuiFeng:      { name: '吹锋', general: '曹秀康',   trigger: '出牌阶段每牌名限一次：把一张牌当任意非延时锦囊/基本牌使用并判定' },
    touSong:       { name: '投颂', general: '曹秀康',   trigger: '每使用两张类别不同的牌时（移志技：昔/今）', tags: ['锁定技'] },

    shenZhan:      { name: '神粘', general: '异沈烬',   trigger: '回合外每回合首次被牌指定为目标时', tags: ['锁定技'] },
    shenHe:        { name: '神喝', general: '异沈烬',   trigger: '每回合每种花色首次使用牌时（四转换技：阳/阴/乾/坤）', tags: ['锁定技', '转换技'] },
    shenWei:       { name: '神味', general: '异沈烬',   trigger: '每回合结束阶段：视为使用一张本回合进过弃牌堆的牌名', tags: ['锁定技'] },
    shenDuo:       { name: '神夺', general: '异沈烬',   trigger: '准备阶段获得当前回合角色两张牌，结束阶段交还两张', tags: ['锁定技'] },
    shenSha:       { name: '神杀', general: '异沈烬',   trigger: '你的【杀】结算后按 5-本回合进弃牌堆花色数 追加结算', tags: ['锁定技'] },
    shenShe:       { name: '神摄', general: '异沈烬',   trigger: '指定目标时：上限比你低则夺牌失上限，否则其摸两张你增加上限', tags: ['锁定技'] },
    shenXuan:      { name: '神旋', general: '异沈烬',   trigger: '指定唯一目标后：若上一张牌的目标含其"上家"，对其造成1点伤害', tags: ['锁定技'] },
    shenTi:        { name: '神啼', general: '异沈烬',   trigger: '体力上限变动时按 体力上限 mod 8 触发对应效果', tags: ['锁定技'] },

    yingBa:        { name: '英霸', general: '郭策', trigger: '出牌阶段限一次：令一名上限>1的其他角色失去1点体力、减1点体力上限并获得1个「平定」标记，然后你减1点体力上限；你对有标记角色用牌无距离限制，有标记角色每回合前X张牌不能指定你为目标（X=标记数）' },
    fuHai:         { name: '覆海', general: '郭策', trigger: '锁定技：有「平定」标记的角色不能响应你对其使用的牌；你使用牌指定有标记角色为目标时，若本回合以此法获得的牌<3，摸1张牌；有标记角色死亡时，你增加X点体力上限并摸X张牌', tags: ['锁定技'] },
    fengHe:        { name: '冯河', general: '郭策', trigger: '锁定技：手牌上限等于体力上限；受到其他角色造成的伤害时令其获得1个「平定」标记，若你有手牌且上限>1，防止本次伤害，减1点体力上限并选择一项：交给一名其他角色1张牌 / 重铸1张牌（重铸可重铸任意手牌）', tags: ['锁定技'] },
    huiShi:        { name: '慧识', general: '郭策', trigger: '出牌阶段限一次：若上限<10，展示牌堆顶5张牌，按花色数X增加X点体力上限（最多加至10），然后可将这5张牌交给一名角色；若该角色手牌数为全场最多，你减1点体力上限' },
    tianYi:        { name: '天翊', general: '郭策', trigger: '觉醒技，准备阶段：若全场存活角色本局都受到过伤害，加2点体力上限并回复1点体力，令一名角色获得「佐幸」', tags: ['觉醒技'] },
    zuoXing:       { name: '佐幸', general: '郭策', trigger: '出牌阶段：若令你获得此技能的角色存活且体力上限>1，令其减1点体力上限，视为使用一张本回合未以此法使用过的普通锦囊牌' },
    huiShi2:       { name: '辉逝', general: '郭策', trigger: '限定技，出牌阶段：若上限>2，减2点体力上限并选择一名角色，令其摸四张牌且其当前未触发的觉醒技视为满足觉醒条件（在其下次准备阶段觉醒）', tags: ['限定技'] },

    zhengBai:      { name: '征拜', general: '戴维', trigger: '出牌阶段：弃置至少两张牌视为使用一张无次数限制的【杀】；若造成伤害，其本回合与你计算距离+1，然后你摸你与其距离+1张牌，本回合你不能弃置与此法弃置牌点数相同的牌，且这些牌不计入手牌上限' },
    taoJin:        { name: '滔进', general: '戴维', trigger: '视为装备「水戒」与「寒冰剑」；出牌阶段限一次：重铸所有此时无法使用的牌，按其中包含的花色数依次选择：1攻击距离+X；2获得X张点数各不相同的牌；3令一名角色下回合手牌上限-X；4令至多X名角色失去1点体力（X为选择该选项的次序）' },
    baoYi:         { name: '保义', general: '戴维', trigger: '锁定技：当你可以发动武器牌效果但未发动，或你令一名角色濒死时，将一张手牌交给该角色，并指定点数从牌堆获得一张该点数的牌', tags: ['锁定技'] }
  };

  // ========================================================================
  //  【武将表】唯一数据源：显示名、体力上限、以及"我这个武将调用哪些技能"。
  //  art: 武将牌立绘图片路径（可选，相对 HTML 所在目录）
  //  startHp: 初始体力（不写就等于上限）
  // ========================================================================
  var GENERALS = {
    '白板':     { name: '白板',          hp: 4, skills: [] },
    // 内部 id 仍沿用 '鸾凤'（代码里 isGeneral、AI 分流都用它），只是显示名改成了神庞统
    '鸾凤':     { name: '神庞统',        hp: 1, skills: ['luanSuo', 'fengLiao', 'kunYu', 'tieSuo', 'forbidDiscard'], art: 'assets/art/神庞统.png' },
    '乐白易川': { name: '乐白易川',      hp: 3, skills: ['kuangCi', 'huanWu'], art: 'assets/art/乐白易川.jpg' },
    '姜小弟':   { name: '姜小弟',        hp: 4, skills: ['xingHun', 'tianTao', 'shenPei', 'huiTian'], art: 'assets/art/姜小弟.png' },
    '乐曹植':   { name: '乐曹植',        hp: 3, skills: ['fu', 'wenLan'], art: 'assets/art/乐曹植.png' },
    '小白':     { name: '小白',          hp: 3, skills: ['feiHua', 'wanYe', 'zhu', 'zhuLimit', 'cuiZhuJian'], art: 'assets/art/小白.png' },
    '祭风卧龙': { name: '祭风卧龙',      hp: Infinity, skills: ['rangXing', 'yueYin', 'fengQi'], art: 'assets/art/祭风卧龙.png' },
    '武诸葛':   { name: '武诸葛',        hp: 7, startHp: 4, skills: ['jinCui', 'qingShi', 'zhiZhe'], art: 'assets/art/武诸葛.png' },
    '威董卓':   { name: '威董卓',        hp: 6, skills: ['guangYong', 'juChui'], art: 'assets/art/威董卓.png' },
    '409':      { name: '409',           hp: 3, skills: ['wangSe', 'quanKong', 'ziJin', 'junTu'], art: 'assets/art/409.png' },
    '程浩志':   { name: '程浩志',        hp: 7, startHp: 6, skills: ['kuangHua', 'shuJue', 'xianShen'], art: 'assets/art/程浩志.png' },
    'zzk':      { name: 'zzk',           hp: 4, skills: ['panXing', 'mingHong', 'boLie'], art: 'assets/art/zzk.png' },
    '陈中江':   { name: '陈中江',        hp: 3, skills: ['longTeng', 'qingSong', 'jiJiao', 'mingDang'], art: 'assets/art/陈中江.png' },
    'sp神关羽': { name: 'sp神关羽',      hp: 4, skills: ['zhanYue', 'fengTian'], art: 'assets/art/sp神关羽.png' },
    '妖沈烬':   { name: '妖沈烬',        hp: 6, skills: ['chouZhi'], art: 'assets/art/妖沈烬.png' },
    '狸逝冥':   { name: '狸逝冥',        hp: 4, skills: ['tuiBei', 'weiShui', 'duoWei'], art: 'assets/art/狸逝冥.png' },
    '曹秀康':   { name: '曹秀康',        hp: 4, skills: ['chuiFeng', 'touSong'], art: 'assets/art/曹秀康.png' },
    '异沈烬':   { name: '异沈烬',        hp: 10, skills: ['shenZhan', 'shenHe', 'shenWei', 'shenDuo', 'shenSha', 'shenShe', 'shenXuan', 'shenTi'], art: 'assets/art/异沈烬.png' },
    '天林梅':   { name: '天林梅',      hp: 3, skills: ['ziWen', 'geDing', 'shangShi'], art: 'assets/art/天林梅.png' },
    '阴间阶梯': { name: '阴间阶梯',    hp: 4, skills: ['shabao', 'zhiJian'], art: 'assets/art/阴间阶梯.svg' },
    '令':       { name: '令',          hp: 3, skills: ['xiaoYao', 'zuiMeng', 'hanMo'], art: 'assets/art/令.png' },
    '传说郭嘉': { name: '传说郭嘉',    hp: 3, skills: ['tianDu', 'yiJi'], art: 'assets/art/传说郭嘉.png' },
    '郭策':     { name: '郭策',        hp: 6, startHp: 3, skills: ['yingBa', 'fuHai', 'fengHe', 'huiShi', 'tianYi', 'huiShi2'], art: 'assets/art/郭策.jpg' },
    '戴维':     { name: '戴维',        hp: 5, skills: ['zhengBai', 'taoJin', 'baoYi'], art: 'assets/art/戴维.jpg' }
  };

  root.EvoData = { SKILLS: SKILLS, GENERALS: GENERALS };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));

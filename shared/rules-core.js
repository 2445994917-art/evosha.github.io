/* ===== shared/rules-core.js ===== */
// ==========================================================================
//  shared/rules-core.js —— 纯逻辑（零 DOM、零全局状态），前后端共用
//
//  这里放的是"只依赖武将/技能数据表"的函数：
//    - 体力文本、武将定义、技能清单、技能标签
//    - hasSkill：角色"是否拥有某技能"的唯一判定（含被封印/失效的拦截）
//  依赖：shared/data.js 必须先加载（提供 EvoData）。
//  不依赖：players / deckPile / 任何 UI。
// ==========================================================================
(function (root) {
  'use strict';

  var D = root.EvoData;
  if (!D) throw new Error('shared/rules-core.js 需要先加载 shared/data.js');
  var SKILLS = D.SKILLS;
  var GENERALS = D.GENERALS;

  // 体力显示：无限血显示成 ∞
  function hpText(value) { return isFinite(value) ? value : '∞'; }

  function generalDef(generalName) { return GENERALS[generalName] || GENERALS['白板']; }

  // 注意：以 player.skills 为准（会被"获得/失去技能"动态修改），没有时退回武将表
  function skillsOf(player) {
    if (!player) return [];
    if (player.skills && player.skills.length !== undefined) return player.skills;
    return generalDef(player.general).skills || [];
  }

  // 取技能的标签（没有标签的技能返回空数组）
  function skillTags(skillId) { return (SKILLS[skillId] && SKILLS[skillId].tags) || []; }

  // 角色"调用技能"的唯一入口：业务代码只问"这个角色有没有这个技能"
  function hasSkill(player, skillId) {
    if (!player) return false;
    // 搏烈（消耗2）：被封印的技能本回合无法发动
    if (player.disabledSkills && player.disabledSkills.indexOf(skillId) !== -1) return false;
    // 封天：该角色所有技能失效（包括锁定技，只有持恒技不受影响）
    if (player.skillVoidTurn) {
      var tags = skillTags(skillId);
      if (tags.indexOf('持恒技') === -1) return false;
    }
    return skillsOf(player).indexOf(skillId) !== -1;
  }

  function isGeneral(player, generalName) { return !!player && player.general === generalName; }

  // 角色是否拥有带某标签的技能（如 hasSkillTag(p, '限定技')）
  function hasSkillTag(player, tag) { return skillsOf(player).some(function (id) { return skillTags(id).indexOf(tag) !== -1; }); }

  // 角色调用的技能清单（带名字与标签），供 UI / 调试使用
  function skillsWithTagsOf(player) {
    return skillsOf(player).map(function (id) {
      var def = SKILLS[id] || { name: id, tags: [] };
      return { id: id, name: def.name, tags: def.tags || [] };
    });
  }

  root.EvoRules = {
    SKILLS: SKILLS,
    GENERALS: GENERALS,
    hpText: hpText,
    generalDef: generalDef,
    skillsOf: skillsOf,
    skillTags: skillTags,
    hasSkill: hasSkill,
    isGeneral: isGeneral,
    hasSkillTag: hasSkillTag,
    skillsWithTagsOf: skillsWithTagsOf
  };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));


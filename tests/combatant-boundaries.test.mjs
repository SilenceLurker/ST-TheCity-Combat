import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCombatant } from '../engine/combatant.js';

test('negative combat stats are clamped to non-negative floors', () => {
    const c = createCombatant({ name: '测试', attackPower: -1000, defensePower: -5, speed: -3, attackLevel: -2, defenseLevel: 0 });
    assert.equal(c.attackPower, 0, 'attackPower 不应为负');
    assert.equal(c.defensePower, 0, 'defensePower 不应为负');
    assert.equal(c.speed, 0, 'speed 不应为负');
    assert.ok(c.attackLevel >= 1, 'attackLevel 至少为 1');
    assert.ok(c.defenseLevel >= 1, 'defenseLevel 至少为 1');
});

test('normal positive values pass through unchanged', () => {
    const c = createCombatant({ name: '正常', attackPower: 50, defensePower: 30, speed: 12, attackLevel: 3 });
    assert.equal(c.attackPower, 50);
    assert.equal(c.defensePower, 30);
    assert.equal(c.speed, 12);
    assert.equal(c.attackLevel, 3);
});

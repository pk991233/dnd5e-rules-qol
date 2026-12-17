import assert from "node:assert/strict";
import test from "node:test";
import {isMelee, spellLevel} from "../scripts/agathys.mjs";

test("Armor of Agathys uses actual cast level across usage card formats and pact slots", () => {
  const item = {id:"armor", system:{level:1}, getFlag:() => undefined};
  const actor = {items:new Map([["armor", item]]), system:{spells:{pact:{level:5}}}};
  const activity = {actor, item};
  for (let level = 1; level <= 9; level++) {
    assert.equal(spellLevel(activity, {}, {message:{system:{spellLevel:level}}}), level);
    assert.equal(spellLevel(activity, {}, {message:{flags:{dnd5e:{use:{spellLevel:level}}}}}), level);
    assert.equal(spellLevel(activity, {scaling:level - 1}, {message:{system:{spellLevel:0}}}), level);
  }
  assert.equal(spellLevel(activity, {spell:{slot:"pact"}}, {}), 5);
  assert.equal(spellLevel(activity, {scaling:false}, {}), 1);
});

test("only melee attack rolls qualify, including unarmed and spell attacks", () => {
  for (const actionType of ["mwak","msak"]) assert.ok(isMelee({type:"attack", actionType}));
  for (const actionType of ["rwak","rsak"]) assert.equal(isMelee({type:"attack", actionType}), false);
  for (const mode of ["thrown","thrown-offhand","ranged"]) assert.equal(isMelee({type:"attack", actionType:"mwak"}, mode), false);
  for (const type of ["save","damage","utility"]) assert.equal(isMelee({type, actionType:"msak"}), false);
});

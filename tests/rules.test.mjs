import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {loadLanguage,t} from "../scripts/common.mjs";
import {keepAfterReroll} from "../scripts/initiative.mjs";
import {reduceParts} from "../scripts/defenses.mjs";

test("reroll a discarded advantage die once, keep the new maximum",() => {
  const die = {modifiers:["adv"],options:{},results:[{result:8,active:false,discarded:true},{result:13,active:true}]};
  keepAfterReroll(die,die.results[0],17);
  assert.deepEqual(die.results.filter(r=>r.active).map(r=>r.result),[17]);
  assert.equal(die.results[0].rerolled,true);
});
test("a worse replacement is binding; disadvantage is resolved again",() => {
  const die = {modifiers:["dis"],options:{},results:[{result:8,active:true},{result:12,active:false,discarded:true}]};
  keepAfterReroll(die,die.results[0],2);
  assert.deepEqual(die.results.filter(r=>r.active).map(r=>r.result),[2]);
});
test("reduction applies across the entire attack and preserves healing and the source roll",() => {
  globalThis.CONFIG={DND5E:{damageTypes:{slashing:{},fire:{}}}};
  const raw=[{type:"slashing",value:4},{type:"healing",value:2},{type:"fire",value:10}];
  assert.deepEqual(reduceParts(raw,7).map(d=>d.value),[0,2,7]);
  assert.deepEqual(reduceParts(raw,100).map(d=>d.value),[0,2,0]);
  assert.deepEqual(raw.map(d=>d.value),[4,2,10]);
});
test("locale selection, partial human overrides, AI fallback and interpolation",async () => {
  const langs=["en","zh-tw","zh-cn"], data={};
  for (const lang of langs) data[lang]=JSON.parse(await readFile(new URL("../lang/"+lang+".json",import.meta.url),"utf8"));
  for (const lang of langs) assert.deepEqual(Object.keys(data[lang].RulesQoL).sort(),Object.keys(data.en.RulesQoL).sort());
  globalThis.game={i18n:{lang:"en",localize:k=>k}};
  globalThis.foundry={utils:{getRoute:r=>r}};
  globalThis.fetch=async route=>{
    const lang=route.split("/").pop().replace(".json","");
    const source=route.includes("/community/") ? {RulesQoL:{takeTen:"Human "+lang}} : data[lang];
    return {ok:true,json:async()=>source};
  };
  for (const [code,lang] of [["en","en"],["cn","zh-cn"],["zh-cn","zh-cn"],["zh-tw.foundry-core-zh-tw","zh-tw"]]) {
    game.i18n.lang=code;
    await loadLanguage();
    assert.equal(t("takeTen"),"Human "+lang);
    assert.equal(t("rerollDie",{n:4}),data[lang].RulesQoL.rerollDie.replace("{n}","4"));
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import {registerReactionAC, beforeEffects, defensiveEffects, reviewCast, flatACChanges} from "../scripts/reaction-ac.mjs";

function setup() {
  const gm = {id:"gm", active:true, isGM:true}, hooks = new Map(), registrations = [];
  const effect = {id:"barrier", uuid:"caster.shield.barrier", changes:[{key:"system.attributes.ac.bonus",mode:2,value:"5"}]};
  const caster = {name:"Defender", ac:15, testUserPermission:() => true};
  const activity = {actor:caster, item:{name:"Shield"}, uuid:"caster.shield.use", activation:{type:"reaction"},
    target:{affects:{type:"self"}}, effects:[{effect}], relevantLevel:1};
  const card = {id:"card", uuid:"ChatMessage.card", author:gm, timestamp:Date.now(), getAssociatedActivity:()=>activity,
    getFlag:(module) => module === "dnd5e" ? null : card.receipt, setFlag:async (_module,_key,v) => {card.receipt=v;}};
  const config = {autoItemEffects:"off",reactionTimeout:30};
  globalThis.Hooks = {on:(n,f)=>hooks.set(n,f)};
  globalThis.game = {user:gm, users:{activeGM:gm}, messages:new Map([[card.id, card]]), modules:new Map(),
    settings:{register:(_id,_s,r)=>registrations.push(r), get:()=>true}, i18n:{localize:s=>s}};
  globalThis.foundry = {utils:{escapeHTML:s=>s},applications:{api:{DialogV2:{wait:async()=>true}}}};
  globalThis.MidiQOL = {configSettings:()=>config};
  globalThis.DAE = {doActivityEffects:async (a,apply,targets,uuids) => {
    assert.deepEqual([a,apply,targets,uuids],[activity,true,[caster],[effect.uuid]]);
    caster.ac += Number(effect.changes[0].value);
  }};
  const enable = () => {
    game.modules.set("midi-qol",{active:true}); game.modules.set("dae",{active:true}); registerReactionAC();
  };
  return {gm,effect,caster,activity,card,config,hooks,registrations,enable};
}

test("flat AC receives the approved bonus once, without changing item data or other AC calculations", () => {
  const actor = {system:{attributes:{ac:{calc:"flat"}}}};
  const changes = [{key:"system.attributes.ac.bonus",mode:2,value:"5",priority:7},
    {key:"system.attributes.ac.min",mode:4,value:"14"}];
  assert.deepEqual(flatACChanges(actor,changes),[{...changes[0],key:"system.attributes.ac.flat"},changes[1]]);
  assert.equal(changes[0].key,"system.attributes.ac.bonus");
  actor.system.attributes.ac.calc="custom";
  assert.equal(flatACChanges(actor,changes),changes);
});

test("setting and workflow hook are exclusive to Midi, default off", () => {
  const {registrations,hooks,enable}=setup();
  registerReactionAC();
  assert.equal(registrations.length,0); assert.equal(hooks.size,0);
  enable();
  assert.equal(registrations[0].default,false);
  assert.ok(hooks.has("midi-qol.preApplyDynamicEffects"));
});

test("manual GM approval completes before hit resolution, ignores selected targets and applies once", async () => {
  const {enable,activity,card,caster}=setup(); enable();
  game.user.targets = new Set([{name:"Attacker"}]);
  const flow={activity, chatCard:card};
  await Promise.all([beforeEffects(flow),beforeEffects(flow)]);
  assert.equal(caster.ac,20); assert.equal(18 >= caster.ac,false); assert.equal(card.receipt,"applied");
  flow.forceApplyEffects = true;
  await beforeEffects(flow); assert.equal(flow.forceApplyEffects,false); assert.equal(caster.ac,20);
});

test("declining a custom +2 reaction, another author, timeout, automatic Midi and opt-out", async () => {
  const {enable,activity,card,caster,effect,config}=setup(); enable();
  activity.item.name = "Guard"; effect.changes[0].value="2";
  const flow={activity,chatCard:card};
  await reviewCast({cardId:card.id},{id:"other"},()=>true);
  assert.equal(card.receipt,undefined);
  config.autoItemEffects="apply"; await beforeEffects(flow); assert.equal(card.receipt,undefined);
  config.autoItemEffects="off"; game.settings.get=()=>false;
  await beforeEffects(flow); assert.equal(card.receipt,undefined); game.settings.get=()=>true;
  card.timestamp-=60000; await beforeEffects(flow); assert.equal(caster.ac,15); card.timestamp=Date.now();
  foundry.applications.api.DialogV2.wait=async()=>false;
  await beforeEffects(flow); assert.equal(card.receipt,"declined");
  foundry.applications.api.DialogV2.wait=async()=>true;
  await beforeEffects(flow); assert.equal(caster.ac,15);
  delete card.receipt; await beforeEffects(flow); assert.equal(caster.ac,17);
});

test("leave ally-targeted activities, transferred effects, level restrictions and unrelated effects to Midi",()=>{
  const {activity,effect}=setup();
  activity.effects[0].level={min:2}; assert.deepEqual(defensiveEffects(activity),[]);
  delete activity.effects[0].level; effect.transfer=true; assert.deepEqual(defensiveEffects(activity),[]);
  effect.transfer=false; activity.target.affects.type="ally"; assert.deepEqual(defensiveEffects(activity),[]);
  activity.target.affects.type="self"; effect.changes[0].key="system.attributes.movement.walk"; assert.deepEqual(defensiveEffects(activity),[]);
});

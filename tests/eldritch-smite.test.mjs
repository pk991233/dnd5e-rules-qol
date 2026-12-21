import test from "node:test";
import assert from "node:assert/strict";
import {ID} from "../scripts/common.mjs";
import {registerEldritchSmite} from "../scripts/eldritch-smite.mjs";
import {registerDamageCards} from "../scripts/damage-cards.mjs";
import {request} from "../scripts/requests.mjs";

function setup({optional=false,midi=false,size="huge",immune=false,hit=true,critical=false,decline=false}={}) {
  const callbacks=new Map(), docs=new Map(), messages=new Map(), rolls=[], prompts=[];
  globalThis.Hooks={on:(name,fn)=>callbacks.set(name,[...(callbacks.get(name)??[]),fn])};
  const fire=(name,...args)=>Promise.all((callbacks.get(name)??[]).map(fn=>fn(...args)));
  const gm={id:"gm",isGM:true,active:true}, modules=new Map();
  if(optional) modules.set("optional-damage",{active:true});
  if(midi) modules.set("midi-qol",{active:true});
  globalThis.MidiQOL={configSettings:()=>({autoCheckHit:"all"})};
  globalThis.game={user:gm,users:{activeGM:gm,find:()=>undefined},modules,combats:[],messages,
    settings:{get:(id,k)=>k==="eldritchSmite"},i18n:{localize:s=>s}};
  globalThis.fromUuidSync=id=>docs.get(id);
  globalThis.fromUuid=async id=>docs.get(id);
  let seq=0;
  globalThis.foundry={utils:{randomID:()=>String(++seq),escapeHTML:String},applications:{api:{DialogV2:{wait:async d=>{
    prompts.push(d); return decline ? false : token.uuid;
  }}}}};
  const fields=doc=>Object.assign(doc,{flags:{},getFlag(ns,k){return this.flags[ns]?.[k];},
    async setFlag(ns,k,v){(this.flags[ns]??={})[k]=v;},async update(updates){for(const [path,value] of Object.entries(updates)) {
      const keys=path.split("."),last=keys.pop(),parent=keys.reduce((p,k)=>p[k]??={},this);
      if(last.startsWith("-="))delete parent[last.slice(2)];else parent[last]=value;
    }}});
  const source=fields({name:"Warlock",uuid:"Actor.w",items:new Map(),isOwner:true,testUserPermission:()=>true,
    system:{spells:{pact:{level:3,value:2,max:2}}}});
  source.items.filter=fn=>[...source.items.values()].filter(fn);
  source.items.set("smite",{name:"魔能重斬",system:{identifier:"eldritch-smite"}});
  const item={id:"blade",name:"Pact blade",type:"weapon",system:{activities:new Map()}};
  const activity={type:"attack",uuid:"Actor.w.Item.blade.Activity.swing",id:"swing",item,actor:source};
  item.system.activities.set(activity.id,activity);source.items.set(item.id,item);
  const target=fields({uuid:"Token.t.Actor.temp",type:"npc",statuses:new Set(),
    system:{attributes:{ac:{value:18},hp:{value:40,max:40,temp:4}},traits:{size,ci:{value:new Set(immune?["prone"]:[])}}},
    async toggleStatusEffect(k,o){assert.deepEqual(o,{active:true});this.statuses.add(k);},
    async applyDamage(parts,opts){assert.equal(parts[0].type,"force");
      const loss=parts[0].value, hp=this.system.attributes.hp, temp=Math.min(hp.temp,loss);
      const updates={"system.attributes.hp.temp":hp.temp-temp,"system.attributes.hp.value":hp.value-loss+temp};
      await fire("dnd5e.preApplyDamage",this,loss,updates,opts);await this.update(updates);await fire("dnd5e.applyDamage",this,loss,opts);
    }});
  const token={uuid:"Scene.s.Token.t",name:"Target",actor:target}, placed={actor:target,document:token};
  for(const doc of [target,token,source])docs.set(doc.uuid,doc);
  gm.targets=new Set([placed]);
  globalThis.ChatMessage={getSpeaker:()=>({}),create:async data=>{
    const msg=fields({id:"c"+(++seq),author:gm,delete:async()=>messages.delete(msg.id)});
    Object.assign(msg,data);messages.set(msg.id,msg);return msg;
  }};
  globalThis.CONFIG={Dice:{DamageRoll:class {
    constructor(formula,_data,opts){this.formula=formula;this.options=opts;rolls.push(this);}
    async evaluate(){this.total=10;return this;}
    toMessage(data){return ChatMessage.create(data);}
  }}};
  registerDamageCards();registerEldritchSmite();
  const w={actor:source,userId:gm.id,activity,targets:gm.targets,hitTargets:new Set(hit?[placed]:[])};
  const prepare=async()=>{
    const attack={options:{},total:hit?18:17,isCritical:critical,isFumble:false};
    await fire("dnd5e.preRollAttackV2",{subject:activity,rolls:[attack],workflow:midi?w:undefined});
    w.attackRoll=attack;
    return {id:"a"+seq,timestamp:seq,author:gm,rolls:[attack],getFlag:(_ns,k)=>k==="roll.type"?"attack":null,
      getAssociatedActivity:()=>activity};
  };
  const damage=(attack,kind)=>({author:gm,timestamp:99,getFlag:(_ns,k)=>k==="roll.type"?"damage":null,
    getOriginatingMessage:()=>({getFlag:()=>undefined,getAssociatedRolls:()=>[attack]}),getAssociatedActivity:()=>activity,
    rolls:[{options:{"optional-damage":true,optionalDamageSlot:{kind}}}]});
  return {prepare,fire,damage,source,target,w,gm,rolls,prompts,messages,docs,token,placed,activity};
}

test("native weapon hit without other modules spends one slot, deals reversible Force damage and knocks Huge prone once",async()=>{
  const g=setup({critical:true}), attack=await g.prepare();
  await Promise.all([g.fire("createChatMessage",attack),g.fire("createChatMessage",attack)]);
  assert.equal(g.source.system.spells.pact.value,1);assert.equal(g.prompts.length,1);
  assert.ok(g.target.statuses.has("prone"));assert.equal(g.rolls[0].formula,"4d8");assert.equal(g.rolls[0].options.isCritical,true);
  const [card]=g.messages.values();assert.equal(card.getFlag(ID,"damageCard").hp,6);
  await request(g.gm,"undoRulesDamage",{id:card.id});assert.equal(g.target.system.attributes.hp.value,40);
  assert.equal(g.target.system.attributes.hp.temp,4);assert.equal(g.source.system.spells.pact.value,1);
});

test("native size and immunity only govern prone; declining, missing or no pact slots spends nothing",async()=>{
  for(const opts of [{size:"grg"},{size:"med",immune:true},{size:"custom"},{decline:true},{hit:false},{noSlots:true},{size:"tiny"}]){
    const g=setup(opts);if(opts.noSlots)g.source.system.spells.pact.value=0;
    await g.fire("createChatMessage",await g.prepare());
    const used=!opts.decline&&opts.hit!==false&&!opts.noSlots;
    assert.equal(g.rolls.length,Number(used));assert.equal(g.source.system.spells.pact.value,opts.noSlots?0:2-Number(used));
    assert.equal(g.target.statuses.has("prone"),opts.size==="tiny");
  }
});

test("Optional Damage's evaluated Eldritch Smite triggers once and never repeats its dice or slot charge, with and without Midi",async()=>{
  for(const midi of [false,true]){
    const g=setup({optional:true,midi}),attack=await g.prepare();
    await g.fire("createChatMessage",attack);assert.equal(g.prompts.length,0);
    const commit=kind=>{const dmg=g.damage(attack,kind);g.w.damageRolls=dmg.rolls;
      return midi?g.fire("midi-qol.RollComplete",g.w):g.fire("createChatMessage",dmg);};
    await commit("divine");assert.ok(!g.target.statuses.has("prone"));
    await commit("eldritch");assert.ok(g.target.statuses.has("prone"));
    g.target.statuses.clear();await commit("eldritch");assert.equal(g.target.statuses.size,0);
    assert.equal(g.rolls.length,0);assert.equal(g.source.system.spells.pact.value,2);assert.equal(g.prompts.length,0);
  }
});

test("Midi without Optional Damage uses confirmed hits and the standalone damage card; aborted workflows do nothing",async()=>{
  const g=setup({midi:true});await g.prepare();
  g.w.aborted=true;await g.fire("midi-qol.RollComplete",g.w);assert.equal(g.prompts.length,0);
  g.w.aborted=false;g.w.hitTargets.clear();await g.fire("midi-qol.RollComplete",g.w);assert.equal(g.rolls.length,0);
  g.w.hitTargets.add(g.placed);await g.fire("midi-qol.RollComplete",g.w);
  assert.equal(g.messages.size,1);assert.ok(g.target.statuses.has("prone"));
});

test("a canceled HP application refunds its reserved slot and creates neither prone nor a receipt",async()=>{
  const g=setup();g.target.applyDamage=async()=>{};await g.fire("createChatMessage",await g.prepare());
  assert.equal(g.source.system.spells.pact.value,2);assert.equal(g.messages.size,0);assert.equal(g.target.statuses.size,0);
});

test("standalone combat limit follows the active turn, including another creature's turn",async()=>{
  const g=setup(), token={document:{uuid:"Scene.s.Token.caster"}};
  g.source.getActiveTokens=()=>[token];
  const combat={id:"battle",round:1,started:true,turns:[{token:token.document}],combatant:{id:"first"}};
  game.combats.push(combat);
  await g.fire("createChatMessage",await g.prepare());await g.fire("createChatMessage",await g.prepare());
  assert.equal(g.rolls.length,1);combat.combatant={id:"second"};
  await g.fire("createChatMessage",await g.prepare());assert.equal(g.rolls.length,2);
});

test("only the chosen hit target falls, even when targets change before the optional damage roll",async()=>{
  const g=setup({optional:true}), other={...g.target,statuses:new Set()};
  const token={uuid:"Scene.s.Token.other",name:"Other",actor:other};
  g.docs.set(token.uuid,token);g.gm.targets.add({document:token,actor:other});
  const attack=await g.prepare();g.gm.targets.clear();
  await g.fire("createChatMessage",g.damage(attack,"eldritch"));
  assert.equal(g.prompts.length,1);assert.ok(g.target.statuses.has("prone"));assert.equal(other.statuses.size,0);
});

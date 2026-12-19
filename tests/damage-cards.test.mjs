import test from "node:test";
import assert from "node:assert/strict";
import {ID} from "../scripts/common.mjs";
import {registerDamageCards,withDamageCard} from "../scripts/damage-cards.mjs";
import {registerAgathys} from "../scripts/agathys.mjs";
import {request} from "../scripts/requests.mjs";

function world() {
  const hooks=new Map(), messages=new Map(), documents=new Map();
  globalThis.Hooks={on:(name,fn)=>hooks.set(name,[...(hooks.get(name)??[]),fn])};
  const fire=(name,...args)=>(hooks.get(name)??[]).forEach(fn=>fn(...args));
  const gm={id:"gm",active:true,isGM:true};
  globalThis.game={user:gm,users:{activeGM:gm},messages,modules:new Map(),settings:{get:()=>true},i18n:{localize:s=>s}};
  globalThis.foundry={utils:{escapeHTML:s=>s}};
  globalThis.fromUuidSync=key=>documents.get(key);
  globalThis.fromUuid=async key=>documents.get(key);
  function update(doc,changes) {
    for(const [path,value] of Object.entries(changes)) {
      const keys=path.split("."), last=keys.pop();
      const parent=keys.reduce((obj,k)=>obj[k]??={},doc);
      if(last.startsWith("-=")) delete parent[last.slice(2)];
      else parent[last]=value;
    }
  }
  function actor(uuid) {
    const obj={uuid,name:uuid,flags:{},system:{attributes:{hp:{value:30,temp:4,max:40}}},items:new Map(),effects:[],
      getFlag(ns,k){return this.flags[ns]?.[k];},testUserPermission:()=>true,
      async update(changes){update(this,changes);},
      async applyDamage(parts,options){
        assert.deepEqual(parts,[{value:15,type:"cold",properties:new Set(["mgc","spell"])}]);
        const loss=this.coldDamage, hp=this.system.attributes.hp, temp=Math.min(loss,hp.temp);
        const changes={"system.attributes.hp.temp":hp.temp-temp,"system.attributes.hp.value":Math.max(0,hp.value-(loss-temp))};
        fire("dnd5e.preApplyDamage",this,loss,changes,options);
        await this.update(changes);
        fire("dnd5e.applyDamage",this,loss,options);
      }};
    documents.set(uuid,obj);return obj;
  }
  globalThis.ChatMessage={getSpeaker:({actor})=>({alias:actor.name}),applyRollMode:()=>{},create:async data=>{
    const doc={...data,id:"m"+messages.size,author:gm,getFlag(ns,k){return this.flags[ns]?.[k];},
      async update(changes){update(this,changes);},async delete(){messages.delete(this.id);}};
    messages.set(doc.id,doc);return doc;
  }};
  registerDamageCards();registerAgathys();
  return {gm,messages,documents,actor,fire};
}

test("a third-level ward creates one separate reversible cold damage card per hit, after defenses",async()=>{
  for (const damage of [15,7,0,30]) {
    const {actor,documents,messages,gm}=world();
    const attacker=actor("Attacker"), defender=actor("Defender");
    attacker.coldDamage=damage;
    defender.effects=[{getFlag:()=>({level:3,castId:"cast"})}];
    const activity={type:"attack",actionType:"mwak"};
    attacker.items.set("weapon",{system:{activities:new Map([["swing",activity]])}});
    documents.set("wardToken",{actor:defender});
    const event={id:"attack1",actor:attacker.uuid,item:"weapon",activity:"swing",castId:"cast",target:"wardToken"};
    await Promise.all([request(gm,"agathysHit",event),request(gm,"agathysHit",event)]);
    assert.equal(messages.size,1);
    const card=[...messages.values()][0], hp=attacker.system.attributes.hp;
    const loss=Math.max(0,damage-4),temp=Math.min(4,damage);
    assert.equal(card.speaker.alias,"Defender");
    assert.deepEqual(card.getFlag(ID,"damageCard"),{target:"Attacker",hp:loss,temp,tempBefore:4,pending:false});
    assert.deepEqual([hp.value,hp.temp],[30-loss,4-temp]);
    hp.value-=2;
    await Promise.all([request(gm,"undoRulesDamage",{id:card.id}),request(gm,"undoRulesDamage",{id:card.id})]);
    assert.deepEqual([hp.value,hp.temp],[28,4]);
    assert.equal(defender.system.attributes.hp.temp,4);
    await request(gm,"agathysHit",event);
    assert.equal(messages.size,1);
  }
});

test("aborting a damage application removes its provisional card; a failed card update remains recoverable",async()=>{
  const {actor,messages,gm}=world(), source=actor("Source"),target=actor("Target");
  const opts={};
  await withDamageCard(source,target,opts,"redirectHit",{},async()=>{});
  assert.equal(messages.size,0);
  target.coldDamage=7;
  const apply=async()=>{
    const card=[...messages.values()][0], updateCard=card.update;
    card.update=async function(){this.update=updateCard; throw Error("chat unavailable");};
    await target.applyDamage([{value:15,type:"cold",properties:new Set(["spell","mgc"])}],opts);
  };
  await assert.rejects(withDamageCard(source,target,opts,"redirectHit",{},apply),/chat unavailable/);
  const card=[...messages.values()][0];
  assert.equal(card.getFlag(ID,"damageCard").pending,true);
  await request(gm,"undoRulesDamage",{id:card.id});
  assert.deepEqual([target.system.attributes.hp.value,target.system.attributes.hp.temp],[30,4]);
  assert.equal(card.getFlag(ID,"damageCard").undone,true);
});

test("a no-card Midi reduction records only the applied balance and leaves standard Midi damage alone",async()=>{
  const {actor,fire,messages,gm}=world(),target=actor("Target");
  const updates={"system.attributes.hp.value":29,"system.attributes.hp.temp":0}, opts={rulesQoLReduction:6};
  fire("dnd5e.preApplyDamage",target,5,updates,opts);
  await target.update(updates);fire("dnd5e.applyDamage",target,5,opts);
  fire("dnd5e.preApplyDamage",target,5,updates,{});fire("dnd5e.applyDamage",target,5,{});
  assert.equal(messages.size,1);
  const card=[...messages.values()][0];
  assert.equal(card.getFlag(ID,"damageCard").hp,1);
  await request(gm,"undoRulesDamage",{id:card.id});
  assert.deepEqual([target.system.attributes.hp.value,target.system.attributes.hp.temp],[30,4]);
});

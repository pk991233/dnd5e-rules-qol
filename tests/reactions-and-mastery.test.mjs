import test from "node:test";
import assert from "node:assert/strict";
import {ID} from "../scripts/common.mjs";
import {expired,pushDestination,slowDeadline} from "../scripts/mastery-effects.mjs";
import {cannotReact,filterReactions,registerReactions} from "../scripts/reactions.mjs";
import {registerDamageCards} from "../scripts/damage-cards.mjs";
import {grazeDamage} from "../scripts/graze.mjs";
import {request} from "../scripts/requests.mjs";

function setup() {
  const gm={id:"gm",active:true,isGM:true}, hooks=new Map();
  globalThis.Hooks={on:(key,fn)=>hooks.set(key,fn)};
  globalThis.game={user:gm,users:{activeGM:gm},modules:new Map(),settings:{get:()=>"publicroll"},
    messages:new Map(),i18n:{localize:s=>s}};
  globalThis.foundry={utils:{getProperty:(obj,key)=>key.split(".").reduce((o,k)=>o?.[k],obj),escapeHTML:s=>s}};
  return hooks;
}

test("AC reactions respect ties, individual bonuses, cover, critical hits and non-attack spells",()=>{
  setup();
  const actor={uuid:"victim",effects:[],system:{attributes:{ac:{value:15},prof:3}},getRollData:()=>({prof:3})};
  const workflow={attackRoll:{total:20},activity:{type:"attack"},targets:new Set([{actor}])};
  const shield={uuid:"shield",actor,item:{name:"護盾術",type:"spell"}};
  const parry={uuid:"parry",actor,item:{name:"Parry",type:"feat",system:{description:{value:"It adds 3 to its AC."}}}};
  const duelist={uuid:"duelist",actor,item:{name:"Defensive Duelist",type:"feat"}};
  const dice={uuid:"defend",actor,type:"utility",item:{name:"Defend"},effects:[{effect:{
    changes:[{key:"system.attributes.ac.bonus",mode:2,value:"1d4 + @prof"}]}}]};
  const other={uuid:"reduce",actor,item:{name:"招架",type:"feat",system:{description:{value:"Reduce damage by 1d8."}}}};
  const apply=()=>{
    const entries=[shield,parry,duelist,dice,other],refs=entries.map(a=>a.uuid);
    filterReactions(entries,{workflow},"reaction",refs);
    assert.deepEqual(entries.map(e=>e.uuid),refs);
    return refs;
  };
  assert.deepEqual(apply(),["defend","reduce"]);
  workflow.attackRoll.total=19;
  assert.deepEqual(apply(),["shield","defend","reduce"]);
  workflow.targetACModifiers=new Map([["victim",2]]);
  assert.deepEqual(apply(),["shield","parry","duelist","defend","reduce"]);
  workflow.attackRoll.isCritical=true;
  assert.deepEqual(apply(),["reduce"]);
  workflow.activity.type="damage";
  assert.equal(apply().length,5);
  workflow.activity.type="attack";
  workflow.attackRoll={total:20};
  workflow.targetACModifiers.clear();
  actor.flags={"midi-qol":{optional:{ward:{ac:"3"}}}};
  assert.equal(filterReactions([],{workflow},"reactionattacked",[]),false);
  actor.flags["midi-qol"].optional.ward.ac="1d8";
  assert.equal(filterReactions([],{workflow},"reactionattacked",[]),undefined);
});

test("Slow spell gates manual, native and Midi reactions only while the target effect applies",()=>{
  const hooks=setup();
  globalThis.ui={notifications:{warn:()=>{}}};
  globalThis.fromUuidSync=id=>{
    if(id==="uncached") throw Error("not loaded");
    return {documentName:"Item",type:id==="spell"?"spell":"weapon",name:"Slow"};
  };
  registerReactions();
  const actor={appliedEffects:[{name:"Translated",origin:"spell"}]};
  const use=hooks.get("dnd5e.preUseActivity");
  assert.equal(use({actor,effectiveActivationType:"reaction"}),false);
  assert.equal(use({actor,effectiveActivationType:"action"}),undefined);
  assert.equal(filterReactions([{actor}],{},"reactiondamage",[]),false);
  for(const e of [{origin:"spell",disabled:true},{origin:"spell",isSuppressed:true},
    {origin:"spell",statuses:new Set(["concentrating"])},{name:"Slow",origin:"weapon"},
    {name:"Slow",getFlag:()=>({kind:"slow"})}]) {
    actor.appliedEffects=[e];assert.equal(cannotReact(actor),false);
  }
  actor.appliedEffects=[{name:"Slowed",origin:"uncached"}];
  assert.equal(cannotReact(actor),true);
  actor.appliedEffects=[];
  assert.equal(use({actor,effectiveActivationType:"reaction"}),undefined);
});

test("Slow mastery crosses round rollover until the source acts, including shared and off-turn attacks",()=>{
  const actor={uuid:"actor"}, attacker={id:"B",tokenId:"two",actor}, first={id:"A"}, third={id:"C"};
  const members=[first,attacker,third], combatants=new Map(members.map(c=>[c.id,c]));
  combatants.contents=members;
  const combat={id:"fight",started:true,round:1,turn:1,combatant:attacker,scene:{id:"scene"},turns:members,combatants};
  globalThis.game={combat,combats:{[Symbol.iterator]:function*(){yield combat;},get:()=>combat},time:{worldTime:100}};
  const lease=slowDeadline(undefined,actor);
  assert.equal(lease.combatant,"B");
  combat.combatant=third;combat.turn=2;
  const outsideTurn=slowDeadline({id:"two",parent:combat.scene},actor);
  game.time.worldTime+=60;
  for (const [round,combatant,turn,expected] of [[1,third,2,false],[2,first,0,false],[2,attacker,1,true]]) {
    Object.assign(combat,{round,combatant,turn});
    assert.equal(expired(lease),expected);
    assert.equal(expired(outsideTurn),expected);
  }
  combat.combatant=first;combat.turn=0;
  combat.getSharedTurnMembers=c=>c===first?[first,attacker]:[c];
  const shared=slowDeadline(undefined,actor);
  assert.equal(expired(shared),false);
  combat.combatant=third;assert.equal(expired(shared),false);
  combat.round++;combat.combatant=first;assert.equal(expired(shared),true);
  combat.started=false;
  assert.deepEqual(slowDeadline(undefined,actor),{time:166});
});

test("Push snaps oblique and diagonal moves, measures the snapped endpoint and checks walls there",()=>{
  const scene={grid:{units:"ft"}}, step=100;
  const token=(x,y)=>({w:step,h:step,document:{x,y,parent:scene,elevation:0,getSnappedPosition:p=>({
    x:Math.round(p.x/step)*step,y:Math.round(p.y/step)*step})},checkCollision:()=>false});
  const a=token(0,0),b=token(200,100);
  globalThis.canvas={scene,dimensions:{sceneRect:{x:0,y:0,right:1000,bottom:1000}},tokens:{placeables:[a,b]},
    grid:{isSquare:true,distance:5,size:step,measurePath:([p,q])=>({distance:Math.max(Math.abs(p.x-q.x),Math.abs(p.y-q.y))/20})}};
  assert.deepEqual(pushDestination(a,b,10),{x:400,y:200,feet:10});
  assert.equal(pushDestination(a,b,3),null);
  assert.notEqual(pushDestination(a,b,3,true).x%100,0);
  b.checkCollision=p=>p.x>400;
  assert.equal(pushDestination(a,b,10).feet,5);
  b.checkCollision=()=>false;b.document.x=100;
  assert.deepEqual(pushDestination(a,b,10),{x:300,y:300,feet:10});
  const short=pushDestination(a,b,1,true);
  assert.equal(short.feet,1);
  canvas.grid.isGridless=true;
  assert.deepEqual(pushDestination(a,b,1),short);
});

test("native Graze card restores exactly the HP and temporary HP lost, including concurrent undo clicks",async()=>{
  setup();
  globalThis.CONFIG={DND5E:{damageTypes:{slashing:{label:"Slashing"}}}};
  const hp={value:15,max:20,temp:2}, marks=new Set(), actor={name:"Source"};
  const victim={uuid:"victim",system:{attributes:{hp}},getFlag:()=>Object.fromEntries([...marks].map(k=>[k,true])),
    applyDamage:async detail=>{assert.equal(detail[0].value,4);hp.temp=0;hp.value-=2;},
    update:async data=>{
      for(const [key,value] of Object.entries(data)) {
        if(key.startsWith("system.")) hp[key.split(".").pop()]=value;
        else if(value===null) marks.delete(key.split("-=").pop());
        else marks.add(key.split(".").pop());
      }
    }};
  globalThis.fromUuid=async()=>victim;
  globalThis.ChatMessage={getSpeaker:()=>({}),applyRollMode:()=>{},create:async data=>{
    const receipt=data.flags[ID].grazeDamage;
    const doc={id:"card1",author:game.user,getFlag:(_ns,key)=>key==="damageCard"?undefined:receipt,update:async()=>{receipt.undone=true;}};
    game.messages.set(doc.id,doc);return doc;
  }};
  registerDamageCards();
  const doc=await grazeDamage(actor,{name:"Target",actor:victim},{system:{properties:[]}},"slashing",4);
  assert.deepEqual([hp.value,hp.temp],[13,0]);
  hp.value-=3;
  await Promise.all([1,2].map(()=>request(game.user,"undoGraze",{id:doc.id})));
  assert.deepEqual([hp.value,hp.temp],[12,2]);
  assert.equal(doc.getFlag().undone,true);
});

test("Midi Graze sends typed damage to the undo card without attaching a hit workflow",async()=>{
  setup();
  globalThis.CONFIG={DND5E:{damageTypes:{slashing:{label:"Slashing"}}}};
  const token={}, target={name:"Target",object:token,actor:{}}, calls=[];
  game.modules.set("midi-qol",{active:true});
  globalThis.MidiQOL={configSettings:()=>({autoApplyDamage:"yesCard"}),applyTokenDamage:async(...args)=>{calls.push(args);}};
  globalThis.ChatMessage={getSpeaker:()=>({}),applyRollMode:()=>{},create:async data=>data};
  await grazeDamage({name:"Source"},target,{system:{properties:["mgc"]}},"slashing",3);
  assert.deepEqual(calls,[[[{type:"slashing",value:3,properties:new Set(["mgc"])}],3,new Set([token]),null,new Set()]]);
});

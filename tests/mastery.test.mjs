import test from "node:test";
import assert from "node:assert/strict";
import {deadline,expired,attackEffects,pushDestination} from "../scripts/mastery-effects.mjs";
import {canTopple} from "../scripts/mastery.mjs";

test("Topple house rule allows smaller, equal, and one-larger creatures across all six sizes",()=>{
  let enabled=true;
  globalThis.game={settings:{get:()=>enabled}};
  const actor=size=>({system:{traits:{size}}});
  const sizes=["tiny","sm","med","lg","huge","grg"];
  for(const [attacker,source] of sizes.entries()) {
    for(const [target,victim] of sizes.entries()) {
      assert.equal(canTopple(actor(source),actor(victim)),target<=attacker+1,source+" vs "+victim);
    }
  }
  assert.equal(canTopple(actor(undefined),actor("med")),false);
  assert.equal(canTopple(actor("med"),actor(undefined)),false);
  enabled=false;
  assert.equal(canTopple(actor("tiny"),actor("grg")),true);
});

test("turn deadlines follow the source combatant, including out-of-turn attacks",()=>{
  const combat={id:"combat",scene:{id:"scene"},started:true,round:2,turn:0,
    turns:[{id:"first",tokenId:"one"},{id:"second",tokenId:"two"}]};
  const combats=new Map([[combat.id,combat]]);
  combats.find=predicate=>[...combats.values()].find(predicate);
  globalThis.game={combats,time:{worldTime:100}};
  const source={id:"two",parent:{id:"scene"}};
  const start=deadline(source,"sap"),end=deadline(source,"vex");
  assert.equal(start.round,2);assert.equal(expired(start),false);
  combat.turn=1;
  assert.equal(expired(start),true);assert.equal(expired(end),false);
  assert.equal(deadline(source,"slow").round,3);
  combat.round=3;combat.turn=0;
  assert.equal(expired(end),true);
  assert.equal(deadline(undefined,"sap").time,106);
});
test("Vex only qualifies on the marked source and target, while Sap applies to any attack",()=>{
  globalThis.game={time:{worldTime:10}};
  const make=(kind,source,target,disabled=false)=>({disabled,getFlag:()=>({kind,source,target,leases:[{time:20}]})});
  const sap=make("sap"),vex=make("vex","one","two");
  const actor={effects:[sap,vex,make("vex","one","two",true)]};
  assert.deepEqual(attackEffects(actor,["two"],"one"),[sap,vex]);
  assert.deepEqual(attackEffects(actor,["three"],"one"),[sap]);
  assert.deepEqual(attackEffects(actor,["two"],"another"),[sap]);
  assert.deepEqual(attackEffects(actor,["two","three"],"one"),[sap]);
  game.time.worldTime=20;assert.deepEqual(attackEffects(actor,["two"],"one"),[]);
});
test("Push stops at walls, tokens and scene bounds; zero direction never moves",()=>{
  const scene={grid:{units:"ft"}};
  const token=(x,y)=>({center:{x:x+50,y:y+50},w:100,h:100,document:{x,y,elevation:0,parent:scene,
    getSnappedPosition:p=>({x:Math.round(p.x/100)*100,y:Math.round(p.y/100)*100})},checkCollision:()=>false});
  const a=token(0,0),b=token(100,0);
  globalThis.canvas={scene,dimensions:{sceneRect:{x:0,y:0,right:1000,bottom:1000}},
    grid:{size:100,distance:5,isSquare:true,measurePath:([p,q])=>({distance:Math.max(Math.abs(p.x-q.x),Math.abs(p.y-q.y))/20})},tokens:{placeables:[a,b]}};
  assert.deepEqual(pushDestination(a,b,10),{x:300,y:0,feet:10});
  b.checkCollision=p=>p.x>=350;assert.equal(pushDestination(a,b,10).feet,5);
  b.checkCollision=()=>false;canvas.tokens.placeables.push(token(300,0));assert.equal(pushDestination(a,b,10).feet,5);
  canvas.dimensions.sceneRect.right=260;assert.equal(pushDestination(a,b,10),null);
  assert.equal(pushDestination(b,b,10),null);
});

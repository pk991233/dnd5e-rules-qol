import {ID,t,label,message,tokenFor,midi} from "./common.mjs";
import {request,handle,locked,decide} from "./requests.mjs";
import {attackEffects,consume,mark,cleanup,deadline,slowDeadline,expired,pushDestination} from "./mastery-effects.mjs";
import {grazeDamage,registerGraze} from "./graze.mjs";

const kinds = new Set(["graze","sap","slow","topple","vex","push"]);
const onDamage = new Set(["slow","vex"]);
const sizeOrder = ["tiny","sm","med","lg","huge","grg"];
const masterySwitches = {askBeforePush:true,pushOffGrid:false,toppleSizeLimit:false};
const mode = () => game.settings.get(ID,"masteryMode");
const details = roll => roll?.options?.[ID];
const dispatch = (name,data) => request(game.users.activeGM,name,data);
const report = err => {console.error(ID,err);ui.notifications.error(t("error"));};
export function canTopple(attacker,target) {
  if (!game.settings.get(ID,"toppleSizeLimit")) return true;
  const sourceSize=sizeOrder.indexOf(attacker.system.traits?.size);
  const targetSize=sizeOrder.indexOf(target.system.traits?.size);
  return sourceSize>=0 && targetSize>=0 && targetSize<=sourceSize+1;
}
function mastery(activity,roll) {
  const weapon = activity?.item;
  if (activity?.type !== "attack" || weapon?.type !== "weapon" || !weapon.system.mastery) return null;
  const pick = roll?.options?.mastery;
  const value = weapon.system.masteryOptions?.some(o=>o.value === pick) ? pick : weapon.system.mastery;
  return kinds.has(value) ? value : null;
}
function prepare(config) {
  const activity = config.subject, actor = activity?.actor;
  if (mode() === "off" || !actor || !config.rolls?.length) return;
  const workflow = config.workflow;
  const source = workflow?.token ?? tokenFor(actor);
  const targets = [...(workflow?.targets ?? game.user.targets)].filter(x=>x.actor);
  const targetIds = targets.map(x=>x.document.uuid);
  const effects = attackEffects(actor,targetIds,source?.document.uuid ?? actor.uuid);
  if (!effects.length && !activity.item?.system.mastery) return;
  for (const effect of effects) {
    if (effect.getFlag(ID,"masteryEffect").kind === "sap") config.disadvantage = true;
    else config.advantage = true;
  }
  const data = {id:foundry.utils.randomID(),midi:!!workflow,source:source?.document.uuid,
    actor:actor.uuid,item:activity.item.id,activity:activity.id,
    targets:targets.map(x=>({uuid:x.document.uuid,ac:x.actor.system.attributes.ac?.value})),
    effects:effects.map(e=>[e.id,e.getFlag(ID,"masteryEffect").revision]),
    start:deadline(source?.document,"sap"),slow:slowDeadline(source?.document,actor),end:deadline(source?.document,"vex")};
  for (const r of config.rolls) (r.options ??= {})[ID] = data;
}
function packet(activity,roll,target,phase) {
  const data = details(roll), kind = mastery(activity,roll);
  if (!data || !kind || (phase === "damage") !== onDamage.has(kind) ||
      (phase === "miss") !== (kind === "graze") || !data.targets.some(x=>x.uuid === target)) return;
  const mod = activity.attack?.ability === "none" ? 0 : Number(roll.data?.mod ?? activity.getRollData().mod ?? 0);
  return {id:data.id,kind,source:data.source,actor:data.actor,item:data.item,activity:data.activity,
    target,phase,mod,prof:Number(activity.actor.system.attributes.prof),until:kind === "vex" ? data.end : kind === "slow" ? data.slow ?? data.start : data.start};
}
async function afterRoll(rolls,{subject}) {
  const roll=rolls?.[0], data=details(roll);
  if (!data || mode() === "off") return;
  if (data.effects.length) await dispatch("masteryConsume",{actor:data.actor,entries:data.effects});
  if (data.midi) return;
  for (const target of data.targets) {
    if (!Number.isFinite(target.ac)) continue;
    const hit=roll.isCritical || (!roll.isFumble && roll.total >= target.ac);
    const event=packet(subject,roll,target.uuid,hit?"hit":"miss");
    if (event) await dispatch("masteryStrike",event);
  }
}
async function midiHits(workflow,manual=false) {
  const roll=workflow.attackRoll;
  if (!details(roll) || workflow.aborted) return;
  for (const token of workflow.targets) {
    let hit=workflow.hitTargets.has(token) || workflow.hitTargetsEC?.has(token);
    if (manual && !hit) {
      const display=workflow.hitDisplayData?.[token.document.uuid];
      const explicitMiss=display?.hitString===game.i18n.localize("midi-qol.misses");
      const ac=details(roll).targets.find(x=>x.uuid===token.document.uuid)?.ac;
      if (!explicitMiss && !Number.isFinite(ac)) continue;
      hit=!explicitMiss && (roll.isCritical || (!roll.isFumble && roll.total>=ac));
    }
    const event=packet(workflow.activity,roll,token.document.uuid,hit?"hit":"miss");
    if (event) await dispatch("masteryStrike",event);
  }
}
export function nativeDamageOptions(hit,actor,options) {
  const roll=hit.attack?.rolls[0], data=details(roll);
  if (!data || data.midi || !onDamage.has(mastery(hit.activity,roll))) return;
  const target = data.targets.find(x=>fromUuidSync(x.uuid)?.actor?.uuid === actor.uuid);
  if (target) options[ID]=packet(hit.activity,roll,target.uuid,"damage");
}
const damagePending=new WeakMap();
function beforeDamage(actor,_amount,updates,options) {
  if (!options?.[ID] || mode() === "off") return;
  const hp=actor.system.attributes.hp;
  const value=key=>updates["system.attributes.hp."+key] ?? updates.system?.attributes?.hp?.[key] ?? hp[key];
  if (value("value")<hp.value || value("temp")<(hp.temp ?? 0)) damagePending.set(options,actor.uuid);
}
function afterDamage(actor,_amount,options) {
  if (damagePending.get(options)!==actor.uuid) return;
  damagePending.delete(options);
  dispatch("masteryStrike",options[ID]).catch(report);
}
async function perform(event,user) {
  if (mode() === "off" || game.user.id !== game.users.activeGM?.id) return;
  const source=event.source && fromUuidSync(event.source), target=fromUuidSync(event.target);
  const actor=fromUuidSync(event.actor), activity=actor?.items.get(event.item)?.system.activities?.get(event.activity);
  const permitted = actor?.testUserPermission(user,"OWNER") || (event.phase==="damage" && target?.actor?.testUserPermission(user,"OWNER"));
  if (!permitted || !target?.actor || activity?.type!=="attack" || activity.item.type!=="weapon" || !kinds.has(event.kind) ||
      event.phase !== (onDamage.has(event.kind) ? "damage" : event.kind==="graze" ? "miss" : "hit") ||
      !(activity.item.system.mastery === event.kind || activity.item.system.masteryOptions?.some(x=>x.value===event.kind)) ||
      (source && source.actor?.uuid !== actor.uuid) || !Number.isFinite(event.mod)) return;
  const {kind}=event;
  if (kind==="push" && !source) return;
  const key=[event.id,target.uuid,kind].join(":");
  await locked("strike:"+target.uuid,async () => {
    const previous=target.getFlag(ID,"masteryEvents") ?? [];
    if (previous.includes(key) || mode()==="off" || (["sap","slow","vex"].includes(kind) && expired(event.until))) return;
    const remember=()=>target.setFlag(ID,"masteryEvents",[...previous.slice(-31),key]);
    const victim=target.actor, values={a:actor.name,b:target.name,kind:t(kind)};
    const skipTopple = async () => {
      await remember();
      await message(actor,"toppleSizeBlocked",values);
    };
    if (kind==="topple" && !canTopple(actor,victim)) return skipTopple();
    const ask = kind==="push" ? (mode()==="ask" || game.settings.get(ID,"askBeforePush"))
      : mode()==="ask" && ["graze","slow","topple"].includes(kind);
    const types=[...(activity.item.system.damage?.base?.types ?? [])].filter(x=>Object.hasOwn(CONFIG.DND5E.damageTypes,x));
    let options=[["yes",label("masteryUse")]];
    if (kind==="graze") options=types.map(x=>[x,CONFIG.DND5E.damageTypes[x].label]);
    if (kind==="push") {
      if (!["tiny","sm","med","lg"].includes(victim.system.traits?.size)) return;
      if (source.parent !== target.parent || !source.object || !target.object || target.parent !== canvas.scene) {
        ui.notifications.warn(t("pushScene"));return;
      }
      const offGrid=game.settings.get(ID,"pushOffGrid");
      const max=pushDestination(source.object,target.object,10,offGrid);
      if (!max) {await remember();return;}
      const distances=new Set([max.feet]);
      if (ask) for (let n=1;n<10;n++) {
        const shorter=pushDestination(source.object,target.object,n,offGrid);
        if (shorter) distances.add(shorter.feet);
      }
      options=[...distances].sort((a,b)=>b-a).map(ft=>[String(ft),label("pushFeet",{n:Number(ft.toFixed(2))})]);
    }
    if (!options.length) return;
    let pick=options[0][0];
    if (ask) {
      const push = kind==="push";
      pick=await decide(actor,kind,push ? "pushPrompt" : "masteryPrompt",values,options,
        push ? {skipKey:"pushSkip",player:user} : {});
    }
    if (!options.some(([id])=>id===pick) || mode()==="off") {await remember();return;}
    if (kind==="graze") {
      const value=Math.max(0,event.mod);
      await grazeDamage(actor,target,activity.item,pick,value);
      await remember();
    } else if (kind==="topple") {
      if (ask && !canTopple(actor,victim)) return skipTopple();
      const dc=8+event.mod+event.prof;
      const saves=await victim.rollSavingThrow({ability:"con",target:dc},{configure:false});
      if (!saves?.length) return;
      const failed=saves[0].total<dc;
      const immune=victim.system.traits?.ci?.value?.has("prone");
      if (failed && !immune && !victim.statuses.has("prone")) await victim.toggleStatusEffect("prone",{active:true});
      await remember();
      await message(actor,failed ? (immune ? "toppleImmune" : "toppleFail") : "topplePass",{...values,dc});
    } else if (kind==="push") {
      const dest=pushDestination(source.object,target.object,Number(pick),game.settings.get(ID,"pushOffGrid"));
      if (!dest) return;
      await target.update({x:dest.x,y:dest.y});
      await remember(); await message(actor,"pushResult",{...values,n:dest.feet});
    } else {
      await mark(kind,source ?? actor,target,activity,event.until);
      await remember();
    }
  });
}
export function registerMastery() {
  registerGraze();
  game.settings.register(ID,"masteryMode",{scope:"world",config:true,type:String,default:"auto",
    name:"RulesQoL.masteryMode",hint:"RulesQoL.masteryHint",
    choices:{auto:"RulesQoL.masteryAuto",ask:"RulesQoL.masteryAsk",off:"RulesQoL.masteryOff"},
    onChange:value=>{if(value==="off") cleanup(true).catch(report);}});
  for (const [key,enabled] of Object.entries(masterySwitches)) {
    game.settings.register(ID,key,{scope:"world",config:true,type:Boolean,default:enabled,
      name:"RulesQoL."+key,hint:"RulesQoL."+key+"Hint"});
  }
  handle("masteryStrike",perform);
  handle("masteryConsume",async ({actor:uuid,entries},user)=>{
    const actor=fromUuidSync(uuid);
    if(game.user.id===game.users.activeGM?.id && actor?.testUserPermission(user,"OWNER")) await consume(actor,entries);
  });
  Hooks.on("dnd5e.preRollAttackV2",prepare);
  Hooks.on("dnd5e.rollAttackV2",(...args)=>afterRoll(...args).catch(report));
  Hooks.on("midi-qol.hitsChecked",w=>{
    if (midi()?.configSettings?.().confirmAttackDamage === "none" || w.workflowOptions?.forceCompletion) return midiHits(w);
  });
  Hooks.on("midi-qol.RollComplete",w=>midiHits(w,midi()?.configSettings?.().autoCheckHit==="none"));
  Hooks.on("midi-qol.preTargetDamageApplication",(target,{workflow:w,damageItem:d})=>{
    if (!w.hitTargets?.has(target) && !w.hitTargetsEC?.has(target) || d.damageSelector && d.damageSelector!=="combinedDamage") return;
    const event=packet(w.activity,w.attackRoll,target.document.uuid,"damage");
    if (event) (d.calcDamageOptions ??= {})[ID]=event;
  });
  Hooks.on("dnd5e.preApplyDamage",beforeDamage);
  Hooks.on("dnd5e.applyDamage",afterDamage);
  for(const hook of ["ready","updateCombat","deleteCombat","deleteCombatant","updateWorldTime","userConnected"])
    Hooks.on(hook,()=>cleanup(mode()==="off").catch(report));
}
export function translateMasterySetting() {
  const setting=game.settings.settings.get(ID+".masteryMode");
  setting.name=t("masteryMode");setting.hint=t("masteryHint");
  setting.choices={auto:t("masteryAuto"),ask:t("masteryAsk"),off:t("masteryOff")};
  for (const key of Object.keys(masterySwitches)) {
    const toggle=game.settings.settings.get(ID+"."+key);
    toggle.name=t(key);
    toggle.hint=t(key+"Hint");
  }
}

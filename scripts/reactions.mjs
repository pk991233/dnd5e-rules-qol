import {ID,midi,warn} from "./common.mjs";

const name = s => String(s ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu,"");
const named = (doc,aliases) => [doc?.system?.identifier,doc?.name,...String(doc?.name??"").split(/[（()）|｜]/)]
  .some(value=>aliases.includes(name(value)));
const slowNames=["slow","緩慢術","缓慢术","緩速術","缓速术"];

function slowEffect(effect) {
  if (effect.getFlag?.(ID,"masteryEffect") || effect.statuses?.has("concentrating")
    || effect.type==="concentration" || effect.transfer) return false;
  let origin;
  if (effect.origin) {
    // An embedded compendium document may not have been loaded on this client yet.
    try { origin=fromUuidSync(effect.origin); } catch { /* Use the applied effect's name. */ }
  }
  const spell=origin?.documentName==="Item" ? origin : origin?.item ?? origin?.parent;
  if (spell?.documentName==="Item") return spell.type==="spell" && named(spell,slowNames);
  return named(effect,[...slowNames,"slowed","緩慢術效果","缓慢术效果"]);
}
export function cannotReact(actor) {
  return Array.from(actor?.appliedEffects ?? actor?.effects ?? []).some(e=>!e.disabled && !e.isSuppressed && slowEffect(e));
}

function maximum(formula,actor) {
  const raw=String(formula??"").trim();
  if (!raw) return;
  if (Number.isFinite(Number(raw))) return Number(raw);
  // Only bound sums of constants, actor fields, and positive dice. Unknown mechanics stay available.
  const data=actor.getRollData?.() ?? {};
  let sum=0;
  for (const part of raw.replace(/\s/g,"").replace(/^\+/,"").split("+")) {
    const die=/^(\d*)d(\d+)$/i.exec(part);
    const value=die ? Number(die[1]||1)*Number(die[2]) : part.startsWith("@")
      ? Number(foundry.utils.getProperty(data,part.slice(1))) : Number(part);
    if (!part || !Number.isFinite(value)) return;
    sum+=value;
  }
  return sum;
}
export function acGain(activity) {
  const item=activity.cachedSpell ?? activity.item, actor=activity.actor;
  if (!item || !actor) return;
  if (item.type==="spell" && named(item,["shield","護盾術","护盾术"])) return 5;
  if (named(item,["defensiveduelist","防禦決鬥者","防御决斗者","防禦式決鬥","防御式决斗"])) return actor.system.attributes.prof;
  const links=Array.from(activity.effects??[]);
  const effects=links.map(entry=>entry.effect ?? item.effects?.get(entry._id??entry.id));
  if ((!activity.type || activity.type==="utility") && effects.length && effects.every(e=>e?.changes?.length && e.changes.every(c=>c.key==="system.attributes.ac.bonus" && c.mode===2))) {
    const values=effects.flatMap(e=>e.changes.map(c=>maximum(c.value,actor)));
    if (values.every(Number.isFinite)) return values.reduce((a,b)=>a+b,0);
  }
  // Many monster Parry cards store their individual bonus only in the description.
  if (!named(item,["parry","招架","格擋","格挡"]) || effects.length) return;
  const text=String(item.system.description?.value??"").replace(/<[^>]*>/g," ").normalize("NFKC");
  const match=/adds?\s+\+?(\d+)\s+to\s+(?:(?:its|their|his|her|the)\s+)?(?:AC|armor class)\b/i.exec(text)
    ?? /(?:AC|護甲等級|护甲等级)\s*(?:增加|提高|提升|獲得|获得|\+)\s*\+?(\d+)/i.exec(text)
    ?? /\+(\d+)\s*(?:點|点)?\s*(?:AC|護甲等級|护甲等级)/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

function acLimit(workflow,actor) {
  if (workflow.isCritical || workflow.attackRoll?.isCritical) return -Infinity;
  const total=workflow.attackTotal ?? workflow.attackRoll?.total, ac=actor.system.attributes.ac;
  if (!Number.isFinite(total) || !Number.isFinite(ac?.value) || actor.type==="vehicle") return;
  if (actor.flags?.["midi-qol"]?.grants?.attack?.bonus) return;
  const targets=Array.from(workflow.targets??[]).filter(t=>t.actor?.uuid===actor.uuid);
  if (targets.length!==1) return;
  const config=midi()?.configSettings?.()?.optionalRules;
  if (config?.challengeModeArmor && config.challengeModeArmor!=="none") return;
  const cover=midi()?.computeCoverBonus?.(workflow.token,targets[0],workflow.activity) ?? 0;
  const adjusted=ac.value+(workflow.targetACModifiers?.get(actor.uuid)??0)+Math.max(0,cover-(Number(ac.cover)||0));
  // Ignoring cover or flanking can only lower AC. This upper bound avoids hiding a viable reaction.
  return adjusted-total;
}
export function filterReactions(activities,options,trigger,refs) {
  const workflow=options?.workflow ?? (options?.workflowId && midi()?.Workflow?.getWorkflow(options.workflowId));
  const actor=activities[0]?.actor ?? (workflow?.targets?.size===1 ? [...workflow.targets][0]?.actor : null);
  if (!actor) return;
  if (cannotReact(actor)) return false;
  if (!["reaction","reactionattacked"].includes(trigger) || workflow?.activity?.type!=="attack" || !workflow.attackRoll) return;
  const margin=acLimit(workflow,actor);
  if (margin===undefined) return;
  for (let i=activities.length-1;i>=0;i--) {
    const gain=acGain(activities[i]);
    if (!Number.isFinite(gain) || gain+margin>0) continue;
    const uuid=activities[i].uuid;
    activities.splice(i,1);
    if (refs!==activities) {
      const j=refs?.indexOf(uuid)??-1;
      if (j>=0) refs.splice(j,1);
    }
  }
  // Midi also offers optional AC bonuses which are stored as flags, without an Activity.
  if (!activities.length && trigger==="reactionattacked") {
    const bonuses=Object.values(actor.flags?.["midi-qol"]?.optional ?? {}).filter(flag=>flag.ac);
    if (bonuses.length && bonuses.every(flag=>{
      const gain=maximum(flag.ac,actor);
      return Number.isFinite(gain) && gain+margin<=0;
    })) return false;
  }
}
export function registerReactions() {
  Hooks.on("midi-qol.ReactionFilter",filterReactions);
  Hooks.on("dnd5e.preUseActivity",activity=>{
    const type=activity.effectiveActivationType ?? activity.activation?.type ?? activity.item?.system.activation?.type;
    if (type?.startsWith("reaction") && cannotReact(activity.actor)) {warn("slowedReaction");return false;}
  });
  Hooks.on("preCreateActiveEffect",effect=>{
    if (effect.parent?.documentName!=="Actor" || !slowEffect(effect) || !midi()) return;
    const key="flags.midi-qol.actions.reactionsMax";
    if (!effect.changes.some(c=>c.key===key)) effect.updateSource({changes:[...effect.toObject().changes,
      {key,mode:CONST.ACTIVE_EFFECT_MODES.OVERRIDE,value:"0",priority:99}]});
  });
}

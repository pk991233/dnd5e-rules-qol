import {ID, has, items, impaired, tokenFor, feet, visible, clearLine, availableUses, label, warn, message, midi} from "./common.mjs";
import {request, decide, handle, locked} from "./requests.mjs";
import {nativeDamageOptions} from "./mastery.mjs";
import {cannotReact} from "./reactions.mjs";
import {withDamageCard} from "./damage-cards.mjs";
import {paidSmite} from "./eldritch-smite.mjs";

const physical = new Set(["bludgeoning","piercing","slashing"]);
const damaging = entry => Number.isFinite(entry.value) && entry.value > 0 && Object.hasOwn(CONFIG.DND5E.damageTypes,entry.type);
export function reduceParts(parts,budget) {
  return parts.map(entry => {
    if (!damaging(entry) || budget <= 0) return entry;
    const used = Math.min(budget,entry.value);
    budget -= used;
    return {...entry,value:entry.value-used};
  });
}
function reactionCycle(token) {
  const combat = game.combats.find(c => c.started && c.turns.some(x=>x.token?.uuid === token.document.uuid));
  if (!combat) return null;
  const index = combat.turns.findIndex(c=>c.token?.uuid === token.document.uuid);
  return `${combat.id}/${combat.round - (combat.turn < index ? 1 : 0)}`;
}
function canReact(token) {
  if (impaired(token.actor) || cannotReact(token.actor) || midi()?.hasUsedReaction?.(token.actor)) return false;
  const mark = token.actor.getFlag(ID,"reaction"), cycle = reactionCycle(token);
  if (!mark) return true;
  return cycle ? mark.cycle !== cycle : Boolean(mark.cycle) || game.time.worldTime >= mark.at + 6
    || (mark.time != null && Date.now() >= mark.time + 6000);
}
function monkLevel(actor) {
  return Number(items(actor,"monk").find(i=>i.type === "class")?.system.levels ?? 0);
}
function eligible(kind,who,source,victim,types) {
  if (!who.actor || !canReact(who) || !has(who.actor,kind)) return false;
  if (kind === "deflect") return who === victim && monkLevel(who.actor)>0 && types.some(k=>physical.has(k));
  return who !== victim && who.actor.uuid !== victim.actor.uuid && feet(who,victim)<=5 && visible(who,source);
}
function redirects(who,ranged) {
  return canvas.tokens.placeables.filter(b => b !== who && b.actor && feet(who,b) <= (ranged ? 60 : 5)
    && visible(who,b) && (!ranged || (!b.actor.statuses.has("coverTotal") && clearLine(who,b,"move"))));
}
async function redirect(who,ranged,types,valid) {
  const actor = who.actor;
  const focus = items(actor,"focus").find(i=>availableUses(i)>0);
  const targets = redirects(who,ranged);
  if (!focus || !targets.length) return;
  const selection = await decide(actor,"deflect","redirectPrompt",{name:who.name},
    targets.flatMap(target=>types.map(type=>[target.id+"/"+type,{name:target.name,damageType:type}])));
  if (!selection || !valid()) return;
  const [id,type] = selection.split("/");
  const target = redirects(who,ranged).find(b=>b.id === id);
  if (!target || !types.includes(type) || availableUses(focus)<1) return warn("changed");
  const dex = Number(actor.system.abilities.dex.mod), dc = 8 + Number(actor.system.attributes.prof) + dex;
  const level = monkLevel(actor), scale = actor.getRollData().scale?.monk?.die;
  const faces = Number(scale?.faces) || Number(String(scale?.die ?? scale ?? "").match(/d(6|8|10|12)$/i)?.[1])
    || (level>=17 ? 12 : level>=11 ? 10 : level>=5 ? 8 : 6);
  await focus.update({"system.uses.spent":focus.system.uses.spent+1});
  let saves;
  try { saves = await target.actor.rollSavingThrow({ability:"dex",target:dc},{configure:false}); }
  catch (error) {await focus.update({"system.uses.spent":focus.system.uses.spent-1}); throw error;}
  if (!saves?.length) {await focus.update({"system.uses.spent":focus.system.uses.spent-1});return;}
  if (saves[0].total >= dc) {await message(actor,"redirectSaved",{b:target.name,dc});return;}
  const roll = await new Roll(`2d${faces} + ${dex}`).evaluate();
  const options = {};
  await withDamageCard(actor,target.actor,options,"redirectHit",{b:target.name,type:CONFIG.DND5E.damageTypes[type].label,dc},
    () => target.actor.applyDamage([{type,value:Math.max(0,roll.total)}],options),roll);
}
const resolved = new Map();
handle("defense",async (data,user,valid) => {
  if (game.user.id !== game.users.activeGM?.id) return;
  const source = fromUuidSync(data.source)?.object, victim = fromUuidSync(data.victim)?.object;
  if (!source?.actor || !victim?.actor || source.document.parent !== canvas.scene || victim.document.parent !== canvas.scene
    || !(user.isGM || source.actor.testUserPermission(user,"OWNER") || victim.actor.testUserPermission(user,"OWNER"))) return;
  const types = [...new Set(data.types)].filter(k=>Object.hasOwn(CONFIG.DND5E.damageTypes,k));
  const amount = Number(data.amount);
  if (!(amount>0) || !Number.isFinite(amount) || !types.length) return;
  const key = [data.event,source.document.uuid,victim.document.uuid].join("|");
  return locked("defenses",async () => {
    if (resolved.has(key)) return resolved.get(key);
    if (!valid()) return 0;
    let remaining = amount;
    const candidates = [["deflect",victim],...canvas.tokens.placeables.map(b=>["interception",b])];
    for (const [kind,who] of candidates) {
      if (remaining<=0 || !eligible(kind,who,source,victim,types)) continue;
      const accepted = await decide(who.actor,kind,"reactionPrompt",{a:who.name,b:victim.name,n:remaining,source:source.name},[["yes",label("react")]]);
      if (!accepted || !valid() || !eligible(kind,who,source,victim,types)) continue;
      const actor = who.actor;
      const bonus = kind === "deflect" ? Number(actor.system.abilities.dex.mod) + monkLevel(actor) : Number(actor.system.attributes.prof);
      const roll = await new Roll(`1d10 + ${bonus}`).evaluate();
      await actor.setFlag(ID,"reaction",{cycle:reactionCycle(who),at:game.time.worldTime,time:Date.now()});
      if (reactionCycle(who)) await midi()?.setReactionUsed?.(actor);
      remaining = Math.max(0,remaining - Math.max(0,roll.total));
      resolved.set(key,amount-remaining);
      await message(actor,"reduced",{a:who.name,b:victim.name,n:remaining},roll);
      if (kind === "deflect" && remaining === 0) {
        try {await redirect(who,Boolean(data.ranged),types,valid);}
        catch (error) {console.error(ID,error); warn("error");}
      }
    }
    if (resolved.size >= 512) resolved.delete(resolved.keys().next().value);
    resolved.set(key,amount-remaining);
    return amount-remaining;
  });
});
async function defense(source,victim,activity,mode,parts,event) {
  if (!source || !victim || activity?.type !== "attack" || !game.users.activeGM) return 0;
  const damage = parts.filter(damaging), amount = damage.reduce((sum,d)=>sum+d.value,0);
  if (!amount || (!has(victim.actor,"deflect") && !canvas.tokens.placeables.some(b=>has(b.actor,"interception")))) return 0;
  const ranged = String(mode ?? "").startsWith("thrown") || activity.actionType?.startsWith("r");
  return await request(game.users.activeGM,"defense",{source:source.document.uuid,victim:victim.document.uuid,
    ranged,types:damage.map(d=>d.type),amount,event}) ?? 0;
}
function nativeAttack(msg,actor) {
  const card = msg?.getOriginatingMessage?.(), activity = msg?.getAssociatedActivity?.() ?? card?.getAssociatedActivity?.();
  if (activity?.type !== "attack") return;
  const attack = card?.getAssociatedRolls?.("attack")?.filter(m => m.timestamp<=msg.timestamp).at(-1);
  const roll = attack?.rolls[0];
  const target = attack?.getFlag("dnd5e","targets")?.find(x=>x.uuid === actor.uuid);
  if (!roll || !target || target.ac == null || (!roll.isCritical && (roll.isFumble || roll.total<target.ac))) return;
  const source = canvas.scene?.id === attack.speaker.scene ? canvas.tokens.get(attack.speaker.token) : null;
  return {source:source ?? tokenFor(activity.actor),activity,attack,mode:roll.options.attackMode};
}
function registerNative() {
  let currentCard;
  // Earlier 5.x chat controls invoke applyDamage without passing the source message.
  if (foundry.utils.isNewerVersion("5.3.0", game.system.version)) {
    const chat = CONFIG.ChatMessage.documentClass.prototype, applyCard = chat.applyChatCardDamage;
    if (applyCard) chat.applyChatCardDamage = function(...args) {
      const previous = currentCard;
      currentCard = this;
      try { return applyCard.apply(this,args); }
      finally { currentCard = previous; }
    };
    Hooks.once("ready",() => {
      const tray = customElements.get("damage-application")?.prototype, getOptions = tray?.getTargetOptions;
      if (getOptions) tray.getTargetOptions = function(...args) {
        const options = getOptions.apply(this,args);
        options.originatingMessage ??= this.chatMessage;
        return options;
      };
    });
  }
  const proto = CONFIG.Actor.documentClass.prototype, original = proto.applyDamage;
  proto.applyDamage = async function(parts,options={}) {
    const msg = options.originatingMessage ?? options.origin ?? currentCard;
    if (Array.isArray(parts) && msg && !msg.flags?.["midi-qol"]?.workflowId && (options.multiplier ?? 1)>0) {
      const hit = nativeAttack(msg,this);
      if (hit) {
        nativeDamageOptions(hit,this,options);
        const amount = await defense(hit.source,tokenFor(this),hit.activity,hit.mode,parts,msg.uuid);
        if (amount>0 || (game.settings.get(ID,"eldritchSmite") && paidSmite(msg.rolls))) {
          const reduced = amount ? reduceParts(parts,amount) : parts;
          return withDamageCard(hit.activity.actor,this,options,amount ? "reducedDamageCard" : "smiteCombined",{target:this.name,n:amount},
            () => original.call(this,reduced,options));
        }
      }
    }
    return original.call(this,parts,options);
  };
}
export function registerDefenses() {
  registerNative();
  Hooks.on("midi-qol.preTargetDamageApplication",async (victim,{workflow:w,damageItem:d}) => {
    if (w.activity?.type !== "attack" || !w.hitTargets?.has(victim) && !w.hitTargetsEC?.has(victim)
      || d.damageSelector && d.damageSelector !== "combinedDamage") return;
    const details = d.damageDetails;
    if (!details?.calcDamageOptions) return;
    const base = details.rawdefaultDamage ?? [], bonus = details.rawbonusDamage ?? [];
    const raw = [...base,...bonus];
    const budget = await defense(w.token,victim,w.activity,w.attackRoll?.options?.attackMode,raw,w.itemCardUuid ?? w.id);
    if (!/card/i.test(midi()?.configSettings?.().autoApplyDamage ?? "")) {
      if (budget) (d.calcDamageOptions ??= {}).rulesQoLReduction = budget;
      else if (game.settings.get(ID,"eldritchSmite") && paidSmite(w.damageRolls)) (d.calcDamageOptions ??= {}).rulesQoLSmite = true;
    }
    if (!budget) return;
    const reduced = reduceParts(raw,budget);
    const combined = [];
    const updatedRaw = [];
    for (const [key,parts] of [["defaultDamage",reduced.slice(0,base.length)],["bonusDamage",reduced.slice(base.length)]]) {
      if (!parts.length) continue;
      const calculated = victim.actor.calculateDamage(parts,details.calcDamageOptions[key]);
      combined.push(...calculated);
      updatedRaw.push(...parts);
      details[key] = calculated;
      details["raw"+key] = parts;
    }
    if (midi()?.configSettings?.().singleConcentrationRoll) {
      combined.push(...(details.otherDamage ?? [])); updatedRaw.push(...(details.rawotherDamage ?? []));
    }
    d.damageDetail = details.combinedDamage = combined;
    d.rawDamageDetail = details.rawcombinedDamage = updatedRaw;
    const hp = victim.actor.system.attributes.hp;
    const net = Math.trunc(combined.reduce((s,x)=>s+(Object.hasOwn(CONFIG.DND5E.damageTypes,x.type) || x.type==="healing" || x.type==="none" ? x.value : 0),0));
    d.tempDamage = Math.min(hp.temp ?? 0,Math.max(0,net));
    d.hpDamage = Math.clamp(net-d.tempDamage,-hp.damage,hp.value);
    d.newHP = hp.value-d.hpDamage;
    d.newTempHP = Math.max((hp.temp ?? 0)-d.tempDamage,...combined.filter(x=>x.type==="temphp").map(x=>x.value));
    d.totalDamage = net;
  });
}

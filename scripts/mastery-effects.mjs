import {ID,t} from "./common.mjs";
import {locked} from "./requests.mjs";

const flag = effect => effect?.getFlag(ID,"masteryEffect");
function isSourceTurn(combat, member) {
  const current = combat.combatant;
  return !!current && (current.id === member.id || !!combat.getSharedTurnMembers?.(current)?.some(c => c.id === member.id));
}
export function slowDeadline(source, actor) {
  const eligible = c => c?.started && (!source || c.scene?.id === source.parent?.id);
  const combats = new Set([game.combat, ...game.combats]);
  for (const combat of combats) {
    if (!eligible(combat)) continue;
    const members = combat.combatants.contents;
    const exact = source && members.find(c => c.tokenId === source.id);
    const matched = exact ? [exact] : members.filter(c => c.actor?.uuid === actor?.uuid);
    const member = matched.length <= 1 ? matched[0] : matched.find(c => isSourceTurn(combat,c))
      ?? [...combat.turns.slice(combat.turn+1), ...combat.turns.slice(0,combat.turn+1)].find(c => matched.includes(c));
    if (member) return {combat:combat.id, combatant:member.id, sourceTurn:true, appliedRound:combat.round,
      appliedTurn:isSourceTurn(combat,member) ? combat.combatant.id : null};
  }
  return {time:game.time.worldTime+6};
}
export function deadline(source,kind) {
  const combat = game.combats.find(c => c.started && c.scene?.id === source?.parent.id && c.turns.some(x => x.tokenId === source.id));
  if (!combat) return {time:game.time.worldTime + (kind === "vex" ? 12 : 6)};
  const index = combat.turns.findIndex(c => c.tokenId === source.id);
  return {combat:combat.id, combatant:combat.turns[index].id,
    round:combat.round + (index <= combat.turn ? 1 : 0), end:kind === "vex"};
}
export function expired(lease) {
  if (!lease.combat) return game.time.worldTime >= lease.time;
  const combat = game.combats.get(lease.combat);
  if (!combat?.started) return true;
  if (lease.sourceTurn) {
    const member = combat.combatants.get(lease.combatant);
    return !member || (isSourceTurn(combat,member) &&
      (combat.round !== lease.appliedRound || combat.combatant.id !== lease.appliedTurn));
  }
  const index = combat.turns.findIndex(c => c.id === lease.combatant);
  return index < 0 || combat.round > lease.round ||
    (combat.round === lease.round && (lease.end ? combat.turn > index : combat.turn >= index));
}
export function attackEffects(actor,targets,source) {
  return actor.effects.filter(effect => {
    const data = flag(effect);
    if (effect.disabled || !data?.leases.some(l => !expired(l))) return false;
    return data.kind === "sap" || (data.kind === "vex" && data.source === source && targets.length === 1 && targets[0] === data.target);
  });
}
export async function consume(actor,entries) {
  await locked("effects:"+actor.uuid,async () => {
    const ids = entries.filter(([id,revision]) => flag(actor.effects.get(id))?.revision === revision).map(([id])=>id);
    if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect",ids);
  });
}
export async function mark(kind,source,target,activity,until) {
  const actor = kind === "vex" ? (source.actor ?? source) : target.actor;
  const key = kind === "vex" ? source.uuid+"/"+target.uuid : kind;
  await locked("effects:"+actor.uuid,async () => {
    const effect = actor.effects.find(e => flag(e)?.key === key);
    const leases = (flag(effect)?.leases ?? []).filter(l=>l.source !== source.uuid && !expired(l));
    leases.push({...until,source:source.uuid});
    const data = {key,kind,source:source.uuid,target:target.uuid,leases,revision:foundry.utils.randomID()};
    if (effect) return effect.update({[`flags.${ID}.masteryEffect`]:data});
    const changes = [];
    if (kind === "slow") {
      const units = actor.system.attributes.movement.units;
      const reduction = units === "m" ? 3 : units === "km" ? 0.003 : units === "mi" ? 10/5280 : 10;
      const movement = actor.system.attributes.movement;
      // Early 5.x stores individual numeric speeds without a shared speed bonus.
      const fields = "bonus" in movement ? ["bonus"] : Object.keys(CONFIG.DND5E.movementTypes);
      for (const field of fields) changes.push({key:"system.attributes.movement."+field,
        mode:CONST.ACTIVE_EFFECT_MODES.ADD,value:String(-reduction)});
    }
    const name = kind === "vex" ? t("vex")+" · "+target.name : t(kind);
    await actor.createEmbeddedDocuments("ActiveEffect",[{name,img:activity.item.img,origin:activity.item.uuid,
      changes,flags:{[ID]:{masteryEffect:data}}}]);
  });
}
export async function cleanup(force=false) {
  if (game.user.id !== game.users.activeGM?.id) return;
  // Include unlinked tokens, even when the GM is viewing a different scene.
  const actors = new Set(game.actors.contents);
  for (const scene of game.scenes) for (const token of scene.tokens) if (!token.actorLink && token.actor) actors.add(token.actor);
  for (const actor of actors) {
    if (!actor.effects.some(e => flag(e))) continue;
    await locked("effects:"+actor.uuid,async () => {
      for (const effect of [...actor.effects]) {
        const data = flag(effect);
        if (!data) continue;
        const leases = force ? [] : data.leases.filter(l=>!expired(l));
        if (!leases.length) await effect.delete();
        else if (leases.length !== data.leases.length) await effect.update({[`flags.${ID}.masteryEffect.leases`]:leases});
      }
    });
  }
}
export function pushDestination(source,target,maxFeet,allowOffGrid=false) {
  // Token rendering interpolates x/y while animating. Measure from the committed positions.
  const committed = token => token.document._source ?? token.document;
  const position=committed(target), attacker=committed(source);
  const origin={x:position.x+target.w/2,y:position.y+target.h/2};
  const dx=origin.x-(attacker.x+source.w/2), dy=origin.y-(attacker.y+source.h/2);
  const length=Math.hypot(dx,dy);
  if (!length || target.document.parent !== canvas.scene) return null;
  const metric = /^(m|met(?:er|re)s?|公尺|米)$/i.test(canvas.scene.grid.units.trim());
  const gridFeet = canvas.grid.distance * (metric ? 5 / 1.5 : 1);
  const snap = !allowOffGrid && !canvas.grid.isGridless;
  if (snap && typeof target.document.getSnappedPosition !== "function") return null;
  const step = snap ? Math.min(gridFeet/4,1) : 1;
  const rect = canvas.dimensions.sceneRect, doc = target.document;
  const diagonal = canvas.grid.isSquare && Math.abs(Math.abs(dx)-Math.abs(dy)) < 0.01;
  let last = null;
  for (let i=1;i<=Math.ceil(maxFeet/step);i++) {
    // A square-grid diagonal uses the scene's diagonal ruler rule.
    const pixels = Math.min(i*step,maxFeet)*canvas.grid.size/gridFeet*(snap && diagonal ? Math.SQRT2 : 1);
    const raw={x:position.x+Math.round(dx/length*pixels), y:position.y+Math.round(dy/length*pixels)};
    const {x,y}=snap ? doc.getSnappedPosition(raw) : raw;
    if ((x===position.x && y===position.y) || (last?.x===x && last?.y===y)) continue;
    if ((x-position.x)*dx+(y-position.y)*dy<=0) continue;
    const center={x:x+target.w/2,y:y+target.h/2};
    const ft=snap ? canvas.grid.measurePath([origin,center]).distance*(metric ? 5/1.5 : 1) : Math.min(maxFeet,i*step);
    if (!(ft>0)) continue;
    if (ft>maxFeet+0.001) break;
    if (x<rect.x || y<rect.y || x+target.w>rect.right || y+target.h>rect.bottom ||
        target.checkCollision(center,{origin,type:"move",mode:"any"})) break;
    if (canvas.tokens.placeables.some(t => t!==target && t!==source && t.document.elevation===doc.elevation &&
       x<committed(t).x+t.w && x+target.w>committed(t).x && y<committed(t).y+t.h && y+target.h>committed(t).y)) break;
    last={x,y,feet:ft};
  }
  return last;
}

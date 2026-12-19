import {ID, matches, midi, t} from "./common.mjs";
import {withDamageCard} from "./damage-cards.mjs";
import {handle, locked, request} from "./requests.mjs";

const wardKey = "agathys";
const rollKey = ID + "-agathysAttack";
const enabled = () => game.settings.get(ID, wardKey);
const ward = effect => effect?.getFlag(ID, wardKey);
const effects = actor => actor?.effects?.filter(effect => ward(effect)) ?? [];
const isGM = () => game.user.id === game.users.activeGM?.id;
const report = error => { console.error(ID, error); ui.notifications.error(t("error")); };

export function spellLevel(activity, config, result) {
  const item = activity.item;
  const base = activity.actor.items.get(item.id)?.system.level ?? item.system.level;
  const levels = [result.message?.system?.spellLevel, result.message?.flags?.dnd5e?.use?.spellLevel,
    item.getFlag("dnd5e", "spellLevel")?.value, activity.actor.system.spells?.[config.spell?.slot]?.level,
    base + Number(config.scaling || 0)];
  return levels.find(level => Number.isInteger(level) && level >= 1 && level <= 9);
}

async function cast(activity, config, result) {
  const {item, actor} = activity;
  if (!enabled() || item?.type !== "spell" || !matches(item, wardKey) || !actor?.isOwner) return;
  // Some imported spell cards expose a separate damage activity for the retaliation.
  if (["damage", "attack", "save"].includes(activity.type) && item.system.activities.size > 1) return;
  const level = spellLevel(activity, config, result);
  if (!level) return;
  const castId = result.message?.id ?? foundry.utils.randomID();
  await request(game.users.activeGM ?? game.user, "agathysCast", {actor:actor.uuid, item:item.id, level, castId});
}

async function applyWard(event, user) {
  const actor = fromUuidSync(event.actor);
  const item = actor?.items?.get(event.item);
  const {level, castId} = event;
  if (!enabled() || (game.users.activeGM && !isGM()) || !actor?.isOwner || !actor.testUserPermission(user, "OWNER")
    || item?.type !== "spell" || !matches(item, wardKey) || !Number.isInteger(level) || level < 1 || level > 9) return;
  await locked("agathysCast:" + actor.uuid, async () => {
    const prior = effects(actor);
    if (prior.some(effect => ward(effect).castId === castId)) return;
    const start = game.time.worldTime;
    const data = {name:item.name, img:item.img, origin:item.uuid, transfer:false, disabled:false,
      duration:{seconds:3600, startTime:start}, flags:{[ID]:{[wardKey]:{castId, level, expires:start + 3600}}}};
    if ((actor.system.attributes.hp.temp ?? 0) < level * 5) await actor.update({"system.attributes.hp.temp":level * 5});
    if (prior.length) await actor.deleteEmbeddedDocuments("ActiveEffect", prior.map(effect => effect.id));
    await actor.createEmbeddedDocuments("ActiveEffect", [data]);
  });
}

export function isMelee(activity, attackMode) {
  if (activity?.type !== "attack" || attackMode === "ranged" || attackMode?.startsWith("thrown")) return false;
  const type = activity.getActionType?.(attackMode) ?? activity.actionType;
  return type ? ["mwak","msak"].includes(type) : activity.attack?.type?.value === "melee";
}

function activeWard(actor) {
  if (!(actor?.system.attributes?.hp?.temp > 0)) return;
  return effects(actor).find(effect => !effect.disabled && !effect.isSuppressed && ward(effect).expires > game.time.worldTime);
}

function prepare(config) {
  const activity = config.subject;
  if (!enabled() || activity?.type !== "attack" || !config.rolls?.length) return;
  const targets = [];
  for (const token of config.workflow?.targets ?? game.user.targets) {
    if (token.actor) targets.push({uuid:token.document.uuid, ac:token.actor.system.attributes.ac?.value});
  }
  if (!targets.length) return;
  const data = {id:foundry.utils.randomID(), midi:!!config.workflow, targets};
  for (const roll of config.rolls) (roll.options ??= {})[rollKey] = data;
}

const hitsAC = (roll, ac) => roll.isCritical || (!roll.isFumble && Number.isFinite(ac) && roll.total >= ac);
function afterAttack(rolls, {subject}) {
  const roll = rolls?.[0], data = roll?.options?.[rollKey];
  if (!data || !isMelee(subject, roll.options.attackMode)) return;
  // The attack dialog may have stayed open while another hit depleted the ward.
  for (const target of data.targets) {
    const effect = activeWard(fromUuidSync(target.uuid)?.actor);
    target.castId = ward(effect)?.castId;
  }
  if (!data.midi) return resolveHits(roll, subject);
}
async function resolveHits(roll, activity, workflow) {
  const data = roll?.options?.[rollKey];
  if (!enabled() || !data || data.midi !== !!workflow || workflow?.aborted || !isMelee(activity, roll.options.attackMode)) return;
  for (const target of data.targets) {
    if (!target.castId) continue;
    const token = fromUuidSync(target.uuid)?.object;
    let hit = hitsAC(roll, target.ac);
    if (workflow) {
      if (!token || !workflow.targets.has(token)) continue;
      hit = workflow.hitTargets.has(token) || workflow.hitTargetsEC?.has(token);
      if (!hit && midi()?.configSettings?.().autoCheckHit === "none") {
        const display = workflow.hitDisplayData?.[target.uuid];
        hit = display?.hitString !== game.i18n.localize("midi-qol.misses") && hitsAC(roll, target.ac);
      }
    }
    if (hit) await request(game.users.activeGM, "agathysHit", {
      id:data.id, actor:activity.actor.uuid, item:activity.item.id, activity:activity.id,
      attackMode:roll.options.attackMode, target:target.uuid, castId:target.castId
    });
  }
}

// A confirmed Midi hit can arrive after damage has already removed the ward.
// Retain the GM's copy of the cast briefly for attacks which captured that specific cast ID.
const ended = new Map();
function remember(effect) {
  if (!isGM() || !ward(effect)) return;
  const data = ward(effect);
  const key = effect.parent.uuid + "/" + data.castId;
  const record = {level:data.level};
  ended.set(key, record);
  setTimeout(() => { if (ended.get(key) === record) ended.delete(key); }, 240000);
}

const receipts = new WeakMap();
async function retaliate(event, user) {
  if (!enabled() || !isGM()) return;
  const attacker = fromUuidSync(event.actor);
  const activity = attacker?.items?.get(event.item)?.system.activities?.get(event.activity);
  const defender = fromUuidSync(event.target)?.actor;
  if (!attacker?.testUserPermission(user, "OWNER") || !isMelee(activity, event.attackMode) || !defender) return;
  await locked("agathysHit:" + attacker.uuid, async () => {
    const key = [event.id, defender.uuid, event.castId].join("/");
    const seen = attacker.getFlag(ID, "agathysHits") ?? [];
    if (!enabled() || seen.includes(key)) return;
    const data = effects(defender).map(ward).find(x => x.castId === event.castId)
      ?? ended.get(defender.uuid + "/" + event.castId);
    if (!data) return;
    const value = data.level * 5;
    const options = {};
    receipts.set(options, [...seen.slice(-31), key]);
    const values = {attacker:attacker.name, defender:defender.name, level:data.level, n:value};
    await withDamageCard(defender,attacker,options,"agathysHit",values,
      () => attacker.applyDamage([{value,type:"cold",properties:new Set(["mgc","spell"])}],options));
  });
}

function remove(actor, list) {
  if (!list.length) return;
  return locked("agathysCast:" + actor.uuid, async () => {
    const ids = list.filter(effect => actor.effects.has(effect.id)).map(effect => effect.id);
    if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  });
}

async function sweep() {
  if (!isGM()) return;
  const actors = new Set(game.actors);
  for (const scene of game.scenes) for (const token of scene.tokens) {
    if (!token.actorLink && token.actor) actors.add(token.actor);
  }
  for (const actor of actors) {
    const expired = effects(actor).filter(effect => !enabled() || !(actor.system.attributes?.hp?.temp > 0)
      || ward(effect).expires <= game.time.worldTime);
    if (expired.length) await remove(actor, expired);
  }
}

export function registerAgathys() {
  handle("agathysCast", applyWard);
  handle("agathysHit", retaliate);
  Hooks.on("dnd5e.postUseActivity", (...args) => { cast(...args).catch(report); });
  Hooks.on("dnd5e.preRollAttackV2", prepare);
  Hooks.on("dnd5e.rollAttackV2", (...args) => { afterAttack(...args)?.catch(report); });
  Hooks.on("midi-qol.hitsChecked", workflow => {
    if (midi()?.configSettings?.().confirmAttackDamage === "none" || workflow.workflowOptions?.forceCompletion)
      return resolveHits(workflow.attackRoll, workflow.activity, workflow);
  });
  Hooks.on("midi-qol.RollComplete", workflow => resolveHits(workflow.attackRoll, workflow.activity, workflow));
  Hooks.on("dnd5e.preApplyDamage", (_actor, _amount, updates, options) => {
    // Commit the hit receipt alongside HP so a repeated notification cannot apply damage twice.
    if (receipts.has(options)) updates["flags." + ID + ".agathysHits"] = receipts.get(options);
  });
  Hooks.on("deleteActiveEffect", remember);
  Hooks.on("updateActor", (actor, changes, _options, userId) => {
    if (!(isGM() || (!game.users.activeGM && userId === game.user.id))) return;
    if (foundry.utils.hasProperty(changes, "system.attributes.hp.temp") && !(actor.system.attributes.hp.temp > 0))
      remove(actor, effects(actor))?.catch(report);
  });
  for (const hook of ["ready","updateWorldTime","userConnected"]) Hooks.on(hook, () => { sweep().catch(report); });
  Hooks.on("updateSetting", setting => { if (setting.key === ID + "." + wardKey) sweep().catch(report); });
}

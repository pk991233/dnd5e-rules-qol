import {ID, esc, midi, t} from "./common.mjs";
import {handle, locked, request} from "./requests.mjs";

const setting = "approvedReactionAC";
const decisions = new Map();
const manual = () => midi()?.configSettings?.()?.autoItemEffects === "off" && game.settings.get(ID, setting);

// Keep the item's effects, including their duration, formulas and DAE expiration flags.
export function defensiveEffects(activity) {
  const activation = activity?.effectiveActivationType ?? activity?.activation?.type;
  const target = activity?.target?.affects?.type;
  if (!activation?.startsWith("reaction") || !(target === "self" || (!target && activity.range?.units === "self"))) return [];
  const level = activity.relevantLevel;
  const effects = Array.from(activity.effects ?? []).filter(link => !link.onSave &&
    !(level < link.level?.min || (link.level?.max != null && level > link.level.max)))
    .map(link => link.effect ?? activity.item?.effects?.get(link._id))
    .filter(effect => effect && !effect.transfer && effect.type !== "enchantment" && !effect.flags?.dae?.dontApply);
  const increasesAC = effects.some(effect => effect.changes?.some(change =>
    change.key === "system.attributes.ac.bonus" && Number(change.mode) === 2 &&
    (Number.isNaN(Number(change.value)) || Number(change.value) > 0)));
  return increasesAC ? effects : [];
}

function askGM(card, activity, deadline) {
  return new Promise(resolve => {
    const id = "rules-qol-ac-" + card.id;
    let timer;
    function finish(allow) {
      if (!decisions.delete(card.uuid)) return;
      clearTimeout(timer);
      resolve(allow === true && Date.now() < deadline);
      foundry.applications.instances?.get(id)?.close();
    }
    decisions.set(card.uuid, finish);
    timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
    foundry.applications.api.DialogV2.wait({
      id, window: {title: t(setting)},
      content: "<p>" + esc(t("reactionACPrompt", {actor: activity.actor.name, item: activity.item.name})) + "</p>",
      buttons: [
        {action: "approve", label: t("reactionACApprove"), callback: () => true},
        {action: "decline", label: t("reactionACDecline"), default: true, callback: () => false}
      ], rejectClose: false
    }).then(finish, () => finish(false));
  });
}

// dnd5e's flat AC calculation returns ac.flat before it reads ac.bonus.
export function flatACChanges(actor, changes) {
  if (actor?.system?.attributes?.ac?.calc !== "flat") return changes;
  return changes.map(change => change.key === "system.attributes.ac.bonus" && Number(change.mode) === 2
    ? {...change, key: "system.attributes.ac.flat"} : change);
}

async function applyToDefender(card, activity, effects) {
  const actor = activity.actor;
  if (game.modules.get("dae")?.active && globalThis.DAE?.doActivityEffects) {
    await DAE.doActivityEffects(activity, true, [actor], effects.map(effect => effect.uuid), {
      origin: activity.uuid, itemCardUuid: card.uuid, spellLevel: activity.relevantLevel,
      metaData: {flags: {[ID]: {approvedACSource: card.uuid}}},
      context: {flags: {dnd5e: {scaling: card.getFlag("dnd5e", "scaling")}}}
    });
    return;
  }
  const updates = [], creates = [];
  for (const effect of effects) {
    const data = effect.toObject();
    data.changes = flatACChanges(actor, data.changes);
    delete data._id;
    data.disabled = false;
    data.origin = activity.uuid;
    data.duration = {...data.duration, startTime: game.time.worldTime,
      startRound: game.combat?.round ?? null, startTurn: game.combat?.turn ?? null};
    foundry.utils.setProperty(data, "flags." + ID + ".reactionSource", effect.id);
    const prior = actor.effects.find(e => e.origin === activity.uuid && e.getFlag(ID, "reactionSource") === effect.id);
    if (prior) updates.push({...data, _id: prior.id});
    else creates.push(data);
  }
  if (updates.length) await actor.updateEmbeddedDocuments("ActiveEffect", updates);
  if (creates.length) await actor.createEmbeddedDocuments("ActiveEffect", creates);
}

export async function reviewCast({cardId}, user, valid) {
  const card = game.messages.get(cardId);
  if (!game.user.isGM || !card || card.author?.id !== user.id || !manual()) return;
  return locked(card.uuid, async () => {
    if (!valid() || card.getFlag(ID, setting)) return;
    const activity = await card.getAssociatedActivity();
    const effects = defensiveEffects(activity);
    if (!effects.length || !activity.actor || (!user.isGM && !activity.actor.testUserPermission(user, "OWNER"))) return;
    // Midi waits up to twice its reaction timeout for the roll and reaction selection together.
    const deadline = card.timestamp + (Number(midi().configSettings().reactionTimeout) || 30) * 1000;
    if (Date.now() >= deadline) return;
    const allow = await askGM(card, activity, deadline);
    if (!allow || !valid() || !manual()) {
      await card.setFlag(ID, setting, "declined");
      return;
    }
    await card.setFlag(ID, setting, "applying");
    try {
      await applyToDefender(card, activity, effects);
      await card.setFlag(ID, setting, "applied");
    } catch (error) {
      await card.setFlag(ID, setting, "failed");
      throw error;
    }
  });
}

export async function beforeEffects(workflow) {
  if (!manual() || !defensiveEffects(workflow.activity).length || !workflow.chatCard) return;
  // Midi's manual Apply Effects path may be re-entered by a second click.
  workflow.forceApplyEffects = false;
  if (workflow.chatCard.getFlag(ID, setting) || workflow.aborted) return;
  await request(game.users.activeGM, setting, {cardId: workflow.chatCard.id});
}

function repairApplyButton(card, html) {
  if (!manual()) return;
  const button = html.querySelector('[data-action="midiApplyEffects"]');
  if (!button || !defensiveEffects(card.getAssociatedActivity?.()).length) return;
  const done = card.getFlag(ID, setting);
  button.disabled = Boolean(done) || !game.user.isGM;
  if (done) button.textContent = t("reactionAC_" + done);
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (game.user.isGM) decisions.get(card.uuid)?.(true);
  }, {capture: true});
}

export function registerReactionAC() {
  if (!game.modules.get("midi-qol")?.active) return;
  game.settings.register(ID, setting, {
    name: "RulesQoL." + setting, hint: "RulesQoL.reactionACHint", scope: "world",
    config: true, type: Boolean, default: false
  });
  handle(setting, reviewCast);
  Hooks.on("preCreateActiveEffect", effect => {
    if (!effect.getFlag(ID, "approvedACSource") || effect.parent?.system?.attributes?.ac?.calc !== "flat") return;
    effect.updateSource({changes: flatACChanges(effect.parent, effect.toObject().changes)});
  });
  Hooks.on("midi-qol.preApplyDynamicEffects", beforeEffects);
  Hooks.on("renderChatMessageHTML", repairApplyButton);
}

export function translateReactionACSetting() {
  const entry = game.settings.settings.get(ID + "." + setting);
  if (entry) Object.assign(entry, {name: t(setting), hint: t("reactionACHint")});
}

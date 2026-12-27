import {ID, midi, t} from "./common.mjs";
import {handle, locked, request} from "./requests.mjs";

const setting = "approvedReactionAC";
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
    if (!manual() || !valid()) return;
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
  button.disabled = true;
  button.textContent = t("reactionAC_" + (done ?? "applying"));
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

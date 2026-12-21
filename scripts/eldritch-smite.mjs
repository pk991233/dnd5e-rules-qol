import {ID, has, label, midi, t, tokenFor} from "./common.mjs";
import {decide, handle, locked, request} from "./requests.mjs";
import {withDamageCard} from "./damage-cards.mjs";

const key = "eldritchSmite";
const attackKey = ID + "-smiteAttack";
const historyKey = "eldritchSmiteUses";
const sizes = new Set(["tiny", "sm", "med", "lg", "huge"]);
const integrated = () => !!game.modules.get("optional-damage")?.active;
export const paidSmite = rolls => rolls?.some(r => r.options?.["optional-damage"] && r.options.optionalDamageSlot?.kind === "eldritch");
const eligible = target => sizes.has(target?.system.traits?.size)
  && !target.system.traits?.ci?.value?.has("prone") && !target.statuses.has("prone");
const weaponAttack = activity => activity?.type === "attack" && activity.item?.type === "weapon";
const hits = (roll, ac) => !roll.isFumble && (roll.isCritical || (Number.isFinite(ac) && roll.total >= ac));
const report = error => { console.error(ID, error); ui.notifications.error(t("error")); };

function prepare(config) {
  const activity = config.subject;
  if (!weaponAttack(activity) || !has(activity.actor, key)) return;
  const source = config.workflow?.token ?? tokenFor(activity.actor);
  const combat = source && game.combats.find(c => c.started && c.turns.some(x => x.token?.uuid === source.document.uuid));
  const targets = Array.from(config.workflow?.targets ?? game.user.targets)
    .filter(token => token.actor && ["npc", "character"].includes(token.actor.type))
    .map(token => ({uuid:token.document.uuid, ac:token.actor.system.attributes.ac?.value}));
  if (!targets.length) return;
  const data = {id:foundry.utils.randomID(), midi:!!config.workflow,
    turn:combat ? [combat.id, combat.round, combat.combatant?.id].join("/") : null, targets};
  for (const roll of config.rolls ?? []) (roll.options ??= {})[attackKey] = data;
}

function packet(attack, activity, targets, paid) {
  const data = attack?.options?.[attackKey];
  if (!data || !weaponAttack(activity) || !targets.length) return;
  return {id:data.id, actor:activity.actor.uuid, weapon:activity.item.id, activity:activity.id,
    critical:!!attack.isCritical, turn:data.turn, targets, paid};
}

function nativeStrike(msg) {
  if (game.user.id !== game.users.activeGM?.id) return;
  const type = msg.getFlag("dnd5e", "roll.type"), paid = integrated();
  if (paid ? type !== "damage" || !paidSmite(msg.rolls) : type !== "attack") return;
  const origin = msg.getOriginatingMessage?.();
  const pinned = msg.rolls?.find(r => r.options?.[attackKey]?.message)?.options[attackKey].message;
  const attackMsg = !paid ? msg : pinned ? game.messages.get(pinned) : origin?.getFlag("dnd5e", "roll.type") === "attack" ? origin
    : origin?.getAssociatedRolls?.("attack")?.filter(m => m.timestamp <= msg.timestamp).at(-1);
  const attack = attackMsg?.rolls?.[0], data = attack?.options?.[attackKey];
  if (!data || data.midi || msg.flags?.["midi-qol"]?.workflowId) return;
  const activity = attackMsg.getAssociatedActivity();
  if (paid && msg.getAssociatedActivity()?.uuid !== activity?.uuid) return;
  const event = packet(attack, activity, data.targets.filter(row => hits(attack, row.ac)).map(row => row.uuid), paid);
  if (event) return resolveStrike(event, msg.author);
}

function midiStrike(w) {
  const attack = w.attackRoll, data = attack?.options?.[attackKey];
  if (!data || w.aborted || !w.actor?.isOwner || (w.userId && w.userId !== game.user.id)) return;
  const paid = integrated();
  if (paid && !paidSmite(w.damageRolls)) return;
  const targets = [...w.targets].filter(token => {
    const row = data.targets.find(r => r.uuid === token.document.uuid);
    if (!row) return false;
    if (w.hitTargets?.has(token) || w.hitTargetsEC?.has(token)) return true;
    if (midi()?.configSettings?.().autoCheckHit !== "none") return false;
    const display = w.hitDisplayData?.[row.uuid];
    return display?.hitString !== game.i18n.localize("midi-qol.misses") && hits(attack, row.ac);
  }).map(t => t.document.uuid);
  const event = packet(attack, w.activity, targets, paid);
  if (event) return request(game.users.activeGM, "eldritchStrike", event);
}

async function resolveStrike(event, user, valid = () => true) {
  if (game.user.id !== game.users.activeGM?.id || !user || integrated() !== event.paid) return;
  const actor = fromUuidSync(event.actor);
  const activity = actor?.items?.get(event.weapon)?.system.activities?.get(event.activity);
  if (!weaponAttack(activity) || !actor.testUserPermission(user, "OWNER") || !has(actor, key)) return;
  return locked("eldritchSmite:" + actor.uuid, async () => {
    const history = actor.getFlag(ID, historyKey) ?? [];
    if (history.some(use => use.id === event.id || (!event.paid && event.turn && use.turn === event.turn))) return;
    const targets = [...new Set(event.targets)].map(uuid => fromUuidSync(uuid))
      .filter(token => ["npc", "character"].includes(token?.actor?.type));
    const slot = () => actor.system.spells?.pact;
    const canSpend = () => slot()?.value > 0 && Number.isInteger(slot().level) && slot().level >= 1 && slot().level <= 9;
    if (!valid() || !targets.length || (event.paid ? !targets.some(t => eligible(t.actor)) : !canSpend())) return;

    let target = targets[0];
    if (!event.paid || targets.length > 1) {
      const selection = await decide(actor, key, event.paid ? "smitePick" : "smiteConfirm",
        {weapon:activity.item.name, level:slot()?.level},
        targets.map(t => [t.uuid, event.paid ? t.name : label("smiteUse", {target:t.name})]), {player:user});
      target = targets.find(t => t.uuid === selection);
    }
    if (!target || !valid() || !has(actor, key) || !fromUuidSync(target.uuid)?.actor) return;
    const record = [...history.slice(-31), {id:event.id, turn:event.turn}];
    const victim = target.actor;
    if (!event.paid) {
      if (!canSpend()) return;
      const {level} = slot();
      const roll = await new CONFIG.Dice.DamageRoll((level + 1) + "d8", {}, {
        type:"force", isCritical:event.critical, critical:{powerfulCritical:game.settings.get("dnd5e", "criticalDamageMaxDice")}
      }).evaluate();
      const options = {};
      let charged = false, recorded = false;
      try {
        await withDamageCard(actor, victim, options, "smiteDamage", {target:target.name}, async () => {
          if (!canSpend() || slot().level !== level) return;
          await actor.update({"system.spells.pact.value":slot().value - 1, ["flags." + ID + "." + historyKey]:record});
          charged = true;
          return victim.applyDamage([{value:roll.total, type:"force", properties:new Set(["mgc"])}], options);
        }, roll, () => { recorded = true; });
      } finally {
        if (charged && !recorded) await actor.update({"system.spells.pact.value":Math.min(slot().max, slot().value + 1),
          ["flags." + ID + "." + historyKey]:history});
      }
      if (!recorded) return;
    }
    if (eligible(victim)) await victim.toggleStatusEffect("prone", {active:true});
    if (event.paid) await actor.setFlag(ID, historyKey, record);
  });
}

export function registerEldritchSmite() {
  handle("eldritchStrike", resolveStrike);
  Hooks.on("dnd5e.preRollAttackV2", prepare);
  Hooks.on("dnd5e.preRollDamageV2", config => {
    if (!integrated() || config.workflow || !weaponAttack(config.subject)) return;
    // Pin the attack when opening the damage dialog, even if another roll is made before submitting it.
    const card = game.messages.get(config.event?.target?.closest?.("[data-message-id]")?.dataset.messageId);
    const attack = card?.getFlag("dnd5e", "roll.type") === "attack" ? card : card?.getAssociatedRolls?.("attack")?.at(-1);
    if (attack) for (const roll of config.rolls ?? []) (roll.options ??= {})[attackKey] = {message:attack.id};
  });
  Hooks.on("createChatMessage", msg => nativeStrike(msg)?.catch(report));
  Hooks.on("midi-qol.RollComplete", w => midiStrike(w)?.catch(report));
}

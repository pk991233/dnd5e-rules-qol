import {ID, has, items, matches, impaired, tokenFor, feet, availableUses, choice, t, label, warn, message, midi} from "./common.mjs";
import {handle, request, decide, locked} from "./requests.mjs";

export function hitDice(actor) {
  if (actor.system.isNPC) {
    const hd = actor.system.attributes.hd;
    return hd?.value > 0 ? [{doc:actor, path:"system.attributes.hd.spent", die:`d${hd.denomination}`, count:hd.value}] : [];
  }
  return actor.items.filter(i => i.type === "class" && i.system.hd?.value > 0)
    .map(i => ({doc:i, path:"system.hd.spent", die:i.system.hd.denomination, count:i.system.hd.value}));
}
function check(h,p,kit) {
  return h && p?.actor?.system.attributes?.hp && has(h.actor,"healer") && !impaired(h.actor)
    && kit?.parent?.uuid === h.actor.uuid && matches(kit,"kit") && availableUses(kit)>0 && feet(h,p)<=5;
}
function actionTurn(token) {
  const c = game.combat;
  if (!c?.started || !c.combatants.some(b=>b.token?.uuid === token.document.uuid)) return null;
  return `${c.id}/${c.round}/${c.combatant?.id}`;
}
export async function battleMedic(actor,preferredKit) {
  const h = tokenFor(actor);
  if (!h || !actor.isOwner || !has(actor,"healer")) return warn("selectHealer");
  const kits = (preferredKit ? [preferredKit] : items(actor,"kit")).filter(i=>availableUses(i)>0);
  if (!kits.length) return warn("noKit");
  const targets = [...game.user.targets];
  if (targets.length > 1) return warn("oneTarget");
  const p = targets[0] ?? h;
  if (feet(h,p)>5) return warn("tooFar");
  if (!hitDice(p.actor).length) return warn("noDice");
  const kitId = await choice(t("healer"),t("medicPrompt",{a:actor.name,b:p.name}),kits.map(i=>[i.id,t("kitUses",{name:i.name,n:availableUses(i)})]));
  if (kitId) return request(game.users.activeGM,"medic",{healer:h.document.uuid,patient:p.document.uuid,kitId});
}
handle("medic",async (payload,user,valid) => {
  if (game.user.id !== game.users.activeGM?.id) return;
  const h = fromUuidSync(payload.healer)?.object, p = fromUuidSync(payload.patient)?.object;
  const kit = h?.actor?.items.get(payload.kitId);
  if (!h?.actor?.testUserPermission(user,"OWNER") || !check(h,p,kit)) return warn("changed");
  return locked("medic",async () => {
    const turn = actionTurn(h);
    const canAct = () => !turn || (actionTurn(h) === turn && h.actor.getFlag(ID,"medicAction") !== turn && !midi()?.hasUsedAction?.(h.actor));
    if (!valid() || !canAct() || !check(h,p,kit)) return warn("changed");
    const dice = hitDice(p.actor);
    const selection = await decide(p.actor,"healer","spendDie",{a:h.name,b:p.name},dice.map(d=>[d.doc.id,label("dieChoice",{name:d.doc.name,die:d.die,n:d.count})]));
    if (!selection) return;
    const hd = hitDice(p.actor).find(d=>d.doc.id === selection);
    if (!hd || !valid() || !canAct() || !check(h,p,kit)) return warn("changed");
    const factor = p.actor.uuid === h.actor.uuid && has(h.actor,"periapt") ? 2 : 1;
    const formula = `1${hd.die} + ${Number(h.actor.system.attributes.prof)}`;
    const roll = await new Roll(factor === 2 ? `2 * (${formula})` : formula).evaluate();
    const undo = [];
    const spend = async (doc,path) => {
      const before = Number(foundry.utils.getProperty(doc,path) ?? 0);
      await doc.update({[path]:before+1});
      undo.push(async () => {
        if (foundry.utils.getProperty(doc,path) === before+1) await doc.update({[path]:before});
      });
    };
    try {
      await spend(kit,"system.uses.spent");
      await spend(hd.doc,hd.path);
      await p.actor.applyDamage([{type:"healing",value:roll.total}]);
    } catch (error) {
      for (const restore of undo.reverse()) await restore();
      throw error;
    }
    if (turn) {
      await h.actor.setFlag(ID,"medicAction",turn);
      await midi()?.setActionUsed?.(h.actor);
    }
    await message(h.actor,"medicResult",{a:h.name,b:p.name},roll);
    return true;
  });
});
export function registerMedic() {
  Hooks.on("renderApplicationV2",(app,element) => {
    const doc = app.document;
    const kit = doc?.documentName === "Item" && matches(doc,"kit") ? doc : null;
    const actor = kit?.actor ?? (doc?.documentName === "Actor" ? doc : null);
    if (!actor?.isOwner || !has(actor,"healer")) return;
    const head = element.querySelector(".window-header");
    if (!head || head.querySelector("[data-rules-medic]")) return;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "header-control fa-solid fa-kit-medical icon";
    btn.dataset.rulesMedic = ""; btn.title = t("healer"); btn.setAttribute("aria-label",btn.title);
    btn.addEventListener("click",() => battleMedic(actor,kit).catch(error=>{console.error(ID,error);warn("error");}));
    head.insertBefore(btn,head.querySelector("[data-action=close]"));
  });
}

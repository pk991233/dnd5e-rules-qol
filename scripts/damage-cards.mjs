import {ID, esc, t} from "./common.mjs";
import {handle, locked, request} from "./requests.mjs";

const applying = new WeakMap();
const midiReceipts = new WeakMap();
const pendingKey = "pendingDamageCards";
const cardKey = "damageCard";
const readCard = doc => doc.getFlag(ID,cardKey) ?? doc.getFlag(ID,"grazeDamage");

function hpLoss(actor, updates) {
  const hp = actor.system.attributes.hp;
  const result = field => updates["system.attributes.hp."+field] ?? updates.system?.attributes?.hp?.[field] ?? hp[field] ?? 0;
  return {target:actor.uuid, hp:Math.max(0,hp.value-result("value")),
    temp:Math.max(0,(hp.temp ?? 0)-result("temp")), tempBefore:hp.temp ?? 0};
}

async function createCard(source, key, values, receipt, roll) {
  const text = esc(t(key,values)), rollMode = game.settings.get("core","rollMode");
  const data = {speaker:ChatMessage.getSpeaker({actor:source}), flags:{[ID]:{[cardKey]:receipt}}};
  if (roll) return roll.toMessage({...data,flavor:text},{rollMode});
  data.content = text;
  ChatMessage.applyRollMode(data,rollMode);
  return ChatMessage.create(data);
}

// Create the card before changing HP. The target keeps its receipt until the card is final.
export async function withDamageCard(source, target, options, key, values, apply, roll, onRecorded) {
  return locked("damageCard:"+target.uuid,async ()=>{
    const card = await createCard(source,key,values,{target:target.uuid,pending:true},roll);
    if (!card) throw Error(t("damageCardFailed"));
    applying.set(options,card.id);
    try {
      return await apply();
    } finally {
      applying.delete(options);
      const receipt = target.getFlag(ID,pendingKey)?.[card.id];
      if (receipt) {
        onRecorded?.(receipt);
        await card.update({[`flags.${ID}.${cardKey}`]:{...receipt,pending:false}});
        await target.update({[`flags.${ID}.${pendingKey}.-=${card.id}`]:null});
      } else await card.delete();
    }
  });
}

function effectiveReceipt(doc, target) {
  const receipt = readCard(doc);
  if (!receipt?.pending || receipt.undone) return receipt;
  return target?.getFlag(ID,pendingKey)?.[doc.id] ?? receipt;
}

async function undo({id},user) {
  if (!user.isGM || game.user.id !== game.users.activeGM?.id) return;
  const doc = game.messages.get(id), original = doc && readCard(doc);
  if (!original) return;
  const target = await fromUuid(original.target);
  if (!target) return ui.notifications.warn(t("grazeMissing"));
  if (!doc.author?.isGM && !(doc.getFlag(ID,cardKey) && doc.author && target.testUserPermission(doc.author,"OWNER"))) return;
  const legacy = !doc.getFlag(ID,cardKey);
  const refunds = legacy ? "grazeRefunds" : "damageRefunds";
  return locked("damageCard:"+target.uuid, async () => {
    const receipt = effectiveReceipt(doc,target);
    if (!receipt || receipt.undone || receipt.pending || (!receipt.hp && !receipt.temp)) return;
    if (!target.getFlag(ID,refunds)?.[id]) {
      const hp = target.system.attributes.hp, update = {[`flags.${ID}.${refunds}.${id}`]:true};
      if (receipt.hp) update["system.attributes.hp.value"] = Math.min(hp.effectiveMax ?? hp.max,hp.value+receipt.hp);
      if (receipt.temp) update["system.attributes.hp.temp"] = Math.max(hp.temp ?? 0,
        Math.min((hp.temp ?? 0)+receipt.temp,receipt.tempBefore ?? receipt.temp));
      await target.update(update);
    }
    await doc.update({[`flags.${ID}.${legacy ? "grazeDamage" : cardKey}`]:{...receipt,pending:false,undone:true}});
    const cleanup = {[`flags.${ID}.${refunds}.-=${id}`]:null};
    if (target.getFlag(ID,pendingKey)?.[id]) cleanup[`flags.${ID}.${pendingKey}.-=${id}`] = null;
    await target.update(cleanup);
  });
}

export function registerDamageCards() {
  Hooks.on("dnd5e.preApplyDamage",(actor,_amount,updates,options)=>{
    const id = applying.get(options);
    if (id) updates[`flags.${ID}.${pendingKey}.${id}`] = hpLoss(actor,updates);
    else if (options?.rulesQoLReduction || options?.rulesQoLSmite)
      midiReceipts.set(options,hpLoss(actor,updates));
  });
  Hooks.on("dnd5e.applyDamage",(actor,_amount,options)=>{
    const receipt = midiReceipts.get(options);
    if (!receipt) return;
    midiReceipts.delete(options);
    createCard(actor,options.rulesQoLReduction ? "reducedDamageCard" : "smiteCombined",{target:actor.name,n:options.rulesQoLReduction},receipt)
      .catch(error=>{console.error(ID,error); ui.notifications.error(t("damageCardFailed"));});
  });
  Hooks.on("renderChatMessageHTML",(doc,element)=>{
    const original = readCard(doc);
    if (!original || !game.user.isGM) return;
    const legacy = !doc.getFlag(ID,cardKey);
    const receipt = effectiveReceipt(doc,original.pending ? fromUuidSync(original.target) : null);
    const content = element.querySelector(".message-content");
    if (!content || receipt.pending) return;
    if (!legacy) {
      const summary = document.createElement("p");
      summary.textContent = t("damageLoss",{hp:receipt.hp,temp:receipt.temp});
      content.append(summary);
    }
    if (!receipt.hp && !receipt.temp) return;
    const button = document.createElement("button");
    button.type="button"; button.disabled=!!receipt.undone;
    button.textContent=t(legacy ? (receipt.undone ? "grazeUndone" : "grazeUndo") : (receipt.undone ? "damageUndone" : "damageUndo"));
    button.onclick=async ()=>{
      button.disabled=true;
      try { await request(game.users.activeGM,"undoRulesDamage",{id:doc.id}); }
      finally { button.disabled=!!readCard(doc)?.undone; }
    };
    content.append(button);
  });
  handle("undoRulesDamage",undo);
  handle("undoGraze",undo);
}

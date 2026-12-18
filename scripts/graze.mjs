import {ID,esc,midi,t,message} from "./common.mjs";
import {handle,locked,request} from "./requests.mjs";

export async function grazeDamage(actor,target,item,type,value) {
  const victim=target.actor, detail=[{type,value,properties:new Set(item.system.properties)}];
  const values={a:actor.name,b:target.name,n:value,type:CONFIG.DND5E.damageTypes[type].label};
  const api=midi();
  if (value && target.object && api?.applyTokenDamage && /card/i.test(api.configSettings().autoApplyDamage)) {
    // A separate damage application keeps the original attack a miss.
    await api.applyTokenDamage(detail,value,new Set([target.object]),null,new Set());
    return message(actor,"grazeResult",values);
  }
  const before={hp:victim.system.attributes.hp.value,temp:victim.system.attributes.hp.temp ?? 0};
  if (value) await victim.applyDamage(detail);
  const hp=victim.system.attributes.hp;
  const receipt={target:victim.uuid,hp:Math.max(0,before.hp-hp.value),temp:Math.max(0,before.temp-(hp.temp??0)),tempBefore:before.temp,undone:false};
  const data={speaker:ChatMessage.getSpeaker({actor}),content:esc(t("grazeResult",values)),flags:{[ID]:{grazeDamage:receipt}}};
  ChatMessage.applyRollMode(data,game.settings.get("core","rollMode"));
  return ChatMessage.create(data);
}
export function registerGraze() {
  Hooks.on("renderChatMessageHTML",(doc,element)=>{
    const receipt=doc.getFlag(ID,"grazeDamage");
    if (!receipt || !game.user.isGM || (!receipt.hp && !receipt.temp)) return;
    const button=document.createElement("button");
    button.type="button";button.disabled=receipt.undone;
    button.textContent=t(receipt.undone?"grazeUndone":"grazeUndo");
    button.onclick=async ()=>{
      button.disabled=true;
      try { await request(game.users.activeGM,"undoGraze",{id:doc.id}); }
      finally { button.disabled=!!doc.getFlag(ID,"grazeDamage")?.undone; }
    };
    element.querySelector(".message-content")?.append(button);
  });
  handle("undoGraze",async ({id},user)=>{
    if (!user.isGM || game.user.id!==game.users.activeGM?.id) return;
    const doc=game.messages.get(id), receipt=doc?.getFlag(ID,"grazeDamage");
    if (!doc?.author?.isGM || !receipt) return;
    const actor=await fromUuid(receipt.target);
    if (!actor) return ui.notifications.warn(t("grazeMissing"));
    return locked("undoGraze:"+actor.uuid,async ()=>{
      if (doc.getFlag(ID,"grazeDamage").undone) return;
      // Mark the HP transaction atomically so retrying a failed chat update is safe.
      if (!actor.getFlag(ID,"grazeRefunds")?.[id]) {
        const hp=actor.system.attributes.hp;
        const update={[`flags.${ID}.grazeRefunds.${id}`]:true};
        if (receipt.hp) update["system.attributes.hp.value"]=Math.min(hp.effectiveMax??hp.max,hp.value+receipt.hp);
        if (receipt.temp) update["system.attributes.hp.temp"]=Math.max(hp.temp??0,Math.min((hp.temp??0)+receipt.temp,receipt.tempBefore??receipt.temp));
        await actor.update(update);
      }
      await doc.update({[`flags.${ID}.grazeDamage.undone`]:true});
      await actor.update({[`flags.${ID}.grazeRefunds.-=${id}`]:null});
    });
  });
}

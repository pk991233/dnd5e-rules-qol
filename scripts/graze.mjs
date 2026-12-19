import {ID,esc,midi,t,message} from "./common.mjs";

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

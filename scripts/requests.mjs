import {ID, choice, owner, t, warn} from "./common.mjs";
const handlers = new Map(), pending = new Map();
const channel = "rulesRequest";
export function handle(kind, fn) { handlers.set(kind,fn); }
function send(to, packet) {
  return ChatMessage.create({whisper:[to], content:foundry.utils.escapeHTML(t("request")),
    flags:{[ID]:{[channel]:packet}}});
}
export function registerRequests() {
  Hooks.on("renderChatMessageHTML", (doc,element) => {
    if (doc.getFlag(ID,channel)) element.hidden = true;
  });
  Hooks.on("createChatMessage", async (doc,_options,userId) => {
    const data = doc.getFlag(ID,channel);
    if (!data || data.to !== game.user.id || !doc.whisper.includes(game.user.id)
      || data.expires < Date.now() || !game.users.get(userId)) return;
    if (data.reply) {
      const p = pending.get(data.id);
      if (p?.to === userId) p.finish(data.value);
      return;
    }
    const fn = handlers.get(data.kind);
    if (!fn) return;
    let value = null;
    try { value = await fn(data.payload, game.users.get(userId), () => Date.now() < data.expires); }
    catch (error) { console.error(ID,error); ui.notifications.error(t("error")); }
    if (Date.now() < data.expires) await send(userId,{reply:true,id:data.id,to:userId,value,expires:data.expires});
  });
}
export async function request(to, kind, payload) {
  if (!to?.active) { warn("noGM"); return null; }
  if (to.id === game.user.id) return handlers.get(kind)(payload,game.user,() => true);
  const id = foundry.utils.randomID(), expires = Date.now() + (kind === "decision" ? 60000 : 240000);
  return new Promise((resolve,reject) => {
    const finish = value => {clearTimeout(timer); pending.delete(id); resolve(value);};
    const timer = setTimeout(() => {warn("expired"); finish(null);}, expires-Date.now());
    pending.set(id,{to:to.id, finish});
    send(to.id,{id,to:to.id,kind,payload,expires}).catch(e => {finish(null); console.error(ID,e);});
  });
}
handle("decision",async (data,user) => {
  if (!user.isGM) return null;
  return choice(t(data.title),t(data.prompt,data.values),data.options,data.skipKey);
});
export function decide(actor,title,prompt,values,options,{skipKey="skip",player}={}) {
  const user = player?.active && !player.isGM && actor.testUserPermission(player,"OWNER") ? player : owner(actor);
  if (user?.id === game.user.id || (!game.user.isGM && actor.isOwner))
    return choice(t(title),t(prompt,values),options,skipKey);
  return request(user,"decision",{title,prompt,values,options,skipKey});
}
const locks = new Map();
export async function locked(key, task) {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  locks.set(key,run);
  try { return await run; } finally { if (locks.get(key) === run) locks.delete(key); }
}

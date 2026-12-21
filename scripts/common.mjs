export const ID = "dnd5e-rules-qol";
export const rules = ["periapt", "survivor", "alert", "healer", "interception", "deflect", "agathys", "eldritchSmite"];
const aliases = {
  eldritchSmite: ["eldritch-smite", "Eldritch Invocations: Eldritch Smite", "魔能重斬", "魔能重斩"],
  agathys: ["armor-of-agathys", "armour-of-agathys", "艾嘉西斯之鎧", "艾嘉西斯之铠", "阿迦西斯之鎧", "阿迦西斯之铠", "阿迦西斯之鎧甲", "阿迦西斯之铠甲"],
  periapt: ["periapt-of-wound-closure", "癒合護身符", "愈合护身符", "傷口癒合護符", "伤口愈合护符"],
  survivor: ["survivor", "survivor-hypervigilance", "hypervigilance", "生存者", "高度警戒"],
  alert: ["alert", "initiative-swap", "警戒", "警觉", "先攻互換", "先攻互换"],
  healer: ["healer", "battle-medic", "治療師", "治疗师", "戰地醫師", "战地医师"],
  kit: ["healers-kit", "healer-kit", "醫療工具組", "医疗工具组", "醫療包", "医疗包"],
  interception: ["interception", "fighting-style-interception", "攔截", "拦截"],
  deflect: ["deflect-attacks", "撥擋攻擊", "拨挡攻击", "偏轉攻擊", "偏转攻击"],
  monk: ["monk", "武僧"],
  focus: ["monks-focus", "monk-focus", "focus-points", "focus-point", "ki", "武僧集中力", "武僧專注", "武僧专注", "集中力", "專注點", "专注点", "氣", "气"]
};
const normalize = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
export function matches(item, key) {
  const names = [item.system?.identifier, item.name, ...String(item.name).split(/[\(\)（）|｜·]/)];
  return names.some(name => aliases[key]?.some(alias => normalize(alias) === normalize(name)));
}
export function items(actor, key) {
  return actor?.items?.filter(item => matches(item, key)) ?? [];
}
export function has(actor, key) {
  if (!game.settings.get(ID, key)) return false;
  return items(actor, key).some(i => key !== "periapt" || (i.system.equipped === true
    && (i.system.attunement !== "required" || i.system.attuned === true)));
}
export const impaired = actor => !actor || ["incapacitated","paralyzed","petrified","stunned","unconscious","dead"].some(s => actor.statuses?.has(s));
export const owner = actor => game.users.find(u => u.active && !u.isGM && u.character?.uuid === actor.uuid)
  ?? game.users.find(u => u.active && !u.isGM && actor.testUserPermission(u, "OWNER")) ?? game.users.activeGM;
export const esc = value => foundry.utils.escapeHTML(String(value ?? ""));
let community = {}, fallback = {}, ai = {};
export async function loadLanguage() {
  const code = game.i18n.lang.toLowerCase().split(".")[0];
  const locale = /tw|hant|hk/.test(code) ? "zh-tw" : /^(cn|zh)/.test(code) ? "zh-cn" : "en";
  const read = async file => {
    const url = foundry.utils.getRoute(`modules/${ID}/lang/${file}.json`);
    const response = await fetch(url);
    if (!response.ok) throw Error(`${ID}: ${response.status} ${file}`);
    return (await response.json()).RulesQoL ?? {};
  };
  [community, ai, fallback] = await Promise.all([read("community/" + locale), read(locale), read("en")]);
}
export function t(key, values={}) {
  const local = game.i18n.localize("RulesQoL." + key);
  const template = community[key] || ai[key] || (local !== "RulesQoL." + key && local) || fallback[key] || key;
  return template.replace(/\{(\w+)\}/g, (match,k) => values[k] ?? match);
}
export function warn(key) { ui.notifications.warn(t(key)); }
export const label = (key,values={}) => ({key,values});
export async function choice(title, prompt, options, skipKey="skip") {
  if (!options.length) return null;
  options = options.map(([id,text]) => {
    if (typeof text === "string") return [id,text];
    if (text.damageType) return [id,text.name + " · " + (CONFIG.DND5E.damageTypes[text.damageType]?.label ?? text.damageType)];
    return [id,t(text.key,text.values)];
  });
  const html = options.map(([id,label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join("");
  return foundry.applications.api.DialogV2.wait({
    window: {title}, content: `<p>${esc(prompt)}</p>${options.length > 1 ? '<select name="pick">' + html + '</select>' : ''}`,
    buttons: [{action:"use", label:options.length === 1 ? options[0][1] : t("choose"),
      callback:(_event,button) => button.form.elements.pick?.value ?? options[0][0]},
      {action:"skip",label:t(skipKey),default:true,callback:() => false}],
    rejectClose:false, close:() => null
  });
}
export const midi = () => game.modules.get("midi-qol")?.active ? globalThis.MidiQOL : null;
export function tokenFor(actor) {
  if (actor?.token?.object) return actor.token.object;
  const tokens = actor?.getActiveTokens?.() ?? [];
  return tokens.find(t => t.controlled) ?? (tokens.length === 1 ? tokens[0] : null);
}
function points(token) {
  const d = token.document;
  const cells = canvas.grid.isGridless ? [] : d.getOccupiedGridSpaceOffsets?.(d._source) ?? [];
  return cells.length ? Array.from(cells, c => canvas.grid.getCenterPoint(c)) : [token.center];
}
export function feet(a,b) {
  if (!a || !b || a.document.parent !== b.document.parent) return Infinity;
  if (a === b) return 0;
  const metric = /^(m|meter|meters|metre|metres|公尺|米)$/i.test(canvas.scene.grid.units?.trim());
  const scale = metric ? 5 / 1.5 : 1;
  const distances = points(a).flatMap(p => points(b).map(q => canvas.grid.measurePath([
    {x:p.x,y:p.y,elevation:a.document.elevation}, {x:q.x,y:q.y,elevation:b.document.elevation}
  ]).distance));
  return Math.min(...distances) * scale;
}
export function clearLine(a,b,type) {
  const backend = CONFIG.Canvas.polygonBackends[type];
  return points(a).some(p => points(b).some(q => !backend.testCollision(p,q,{type,mode:"any"})));
}
export function visible(a,b) {
  if (b.document.hidden) return false;
  if (midi()?.canSee) return Boolean(midi().canSee(a,b));
  if (!clearLine(a,b,"sight")) return false;
  if (!canvas.scene.tokenVision) return !a.actor.statuses.has("blinded") && !b.actor?.statuses.has("invisible");
  const observer = a.vision?.active ? a.vision : new CONFIG.Canvas.visionSourceClass({
    sourceId: ID + "-" + a.id, object:a
  });
  try {
    if (observer !== a.vision) observer.initialize(a._getVisionSourceData());
    const tests = points(b).map(point => ({point, los:new Map()}));
    const modes = [...(a.document.detectionModes ?? [])];
    if (!modes.some(mode=>mode.id === "lightPerception")) modes.push({id:"lightPerception",enabled:true,range:Infinity});
    return modes.some(mode => {
      const impl = CONFIG.Canvas.detectionModes[mode.id];
      if (!impl || !mode.enabled || (impl.type !== 0 && mode.id !== "blindsight")) return false;
      return impl.testVisibility(observer,mode,{object:b,tests});
    });
  } finally { if (observer !== a.vision) observer.destroy(); }
}
export async function message(actor, key, values={}, roll=null) {
  const data = {speaker:ChatMessage.getSpeaker({actor}), flavor:esc(t(key,values))};
  const rollMode = game.settings.get("core","rollMode");
  if (roll) return roll.toMessage(data,{rollMode});
  data.content = data.flavor;
  delete data.flavor;
  ChatMessage.applyRollMode(data,rollMode);
  return ChatMessage.create(data);
}
export function availableUses(item) {
  if (!item || item.system.quantity === 0) return 0;
  const uses = item.system.uses;
  const max = Number(uses?.max);
  return Number.isFinite(max) && max > 0 ? Math.max(0,max - Number(uses.spent ?? 0)) : 0;
}

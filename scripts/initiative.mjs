import {ID, has, impaired, label, warn, message} from "./common.mjs";
import {handle, request, decide, locked} from "./requests.mjs";

// Attach the choice to the roll the system is about to evaluate. The caller
// receives the same roll, with its original bonus dice and tiebreaker.
function afterEvaluate(roll, fn) {
  const evaluate = roll.evaluate;
  roll.evaluate = async function(...args) {
    const result = await evaluate.apply(this,args);
    delete this.evaluate;
    await fn(result);
    return result;
  };
}
export function keepAfterReroll(die, picked, value) {
  const entries = die.results.filter(r => !r.rerolled && (r.active || r.discarded));
  const replacement = {...picked, result:value, active:true};
  delete replacement.count;
  delete replacement.discarded;
  const minimum = die.options?.minimum, maximum = die.options?.maximum;
  if (Number.isFinite(minimum)) replacement.count = Math.max(value,minimum);
  if (Number.isFinite(maximum)) replacement.count = Math.min(replacement.count ?? value,maximum);
  picked.rerolled = true; picked.active = false; picked.discarded = true;
  die.results.push(replacement);
  entries.splice(entries.indexOf(picked),1,replacement);
  const low = die.modifiers.some(m => /^(dis|kl)/.test(m));
  const winner = entries.reduce((a,b) => (low ? b.result < a.result : b.result > a.result) ? b : a);
  for (const entry of entries) {
    entry.active = entry === winner;
    if (entry.active) delete entry.discarded;
    else entry.discarded = true;
  }
}
async function vigilance(roll, actor) {
  const die = roll.dice[0];
  if (die?.faces !== 20) return;
  const eligible = die.results.map((r,i) => [r,i]).filter(([r]) => !r.rerolled && (r.active || r.discarded) && r.result <= 9);
  if (!eligible.length) return;
  const pick = await decide(actor,"survivor","rerollPrompt",{name:actor.name},
    eligible.map(([r,i]) => [String(i),label("rerollDie",{n:r.result})]));
  const chosen = eligible.find(([,i]) => String(i) === pick);
  if (!chosen) return;
  const next = await new Roll("1d20").evaluate();
  keepAfterReroll(die,chosen[0],next.total);
  roll._total = roll._evaluateTotal();
}
export function registerDice() {
  Hooks.on("dnd5e.postDeathSaveRollConfiguration",(rolls,config) => {
    if (!rolls[0] || !has(config.subject,"periapt")) return;
    afterEvaluate(rolls[0],async roll => {
      const die = roll.dice[0], face = die?.results.find(r => r.active);
      if (!face || die.faces !== 20 || face.result > 9 || die.total >= 10) return;
      if (!await decide(config.subject,"periapt","deathPrompt",{name:config.subject.name,n:face.result},[["yes",label("takeTen")]])) return;
      face.active = false; face.discarded = true;
      die.results.push({result:10,active:true});
      roll._total = roll._evaluateTotal();
      // Preserve the stated automatic success even when a negative bonus remains.
      roll.options.target = Math.min(roll.options.target ?? 10,roll.total);
    });
  });
  Hooks.on("dnd5e.preRollHitDieV2", config => {
    if (config.modifyHitPoints === false || !has(config.subject,"periapt") || !config.rolls?.[0]) return;
    const r = config.rolls[0];
    r.parts = [`2 * (${r.parts.join(" + ")})`];
  });
  const proto = CONFIG.Combatant.documentClass.prototype, original = proto.getInitiativeRoll;
  proto.getInitiativeRoll = function(...args) {
    const roll = original.apply(this,args);
    if (roll && has(this.actor,"survivor")) afterEvaluate(roll,r => vigilance(r,this.actor));
    return roll;
  };
  const combat = CONFIG.Combat.documentClass.prototype, rollInitiative = combat.rollInitiative;
  combat.rollInitiative = async function(ids,...args) {
    const result = await rollInitiative.call(this,ids,...args);
    const rolled = (typeof ids === "string" ? [ids] : Array.from(ids ?? [])).map(id => this.combatants.get(id))
      .filter(c => c?.isOwner && c.initiative != null && has(c.actor,"alert"));
    if (rolled.length) await request(game.users.activeGM,"offerSwaps",{ids:rolled.map(c=>c.uuid)});
    // A newly rolled ally may make a previously pending swap possible.
    else if (game.users.activeGM && this.combatants.some(c=>c.getFlag(ID,"pendingSwap")))
      await request(game.users.activeGM,"offerSwaps",{ids:[],combat:this.uuid});
    return result;
  };
}
const allies = (a,b) => a.id !== b.id && a.actor && b.actor && a.token && b.token
  && a.token.disposition === b.token.disposition && !impaired(a.actor) && !impaired(b.actor)
  && Number.isFinite(a.initiative) && Number.isFinite(b.initiative);
handle("offerSwaps",async (payload,user,valid) => {
  if (game.user.id !== game.users.activeGM?.id) return;
  const rolled = (payload.ids ?? []).map(id => fromUuidSync(id)).filter(c => c?.documentName === "Combatant"
    && c.testUserPermission(user,"OWNER") && c.actor && has(c.actor,"alert"));
  const combat = rolled[0]?.parent ?? (payload.combat && fromUuidSync(payload.combat));
  if (combat?.documentName !== "Combat") return;
  await locked(combat.uuid,async () => {
    if (!valid()) return;
    for (const c of rolled.filter(c=>c.parent === combat)) await c.setFlag(ID,"pendingSwap",true);
    for (const c of combat.combatants.filter(c=>c.getFlag(ID,"pendingSwap"))) {
      if (!has(c.actor,"alert") || impaired(c.actor) || c.initiative == null) {await c.unsetFlag(ID,"pendingSwap");continue;}
      const choices = combat.combatants.filter(b => allies(c,b));
      if (!choices.length) continue;
      const start = c.initiative;
      const id = await decide(c.actor,"alert","swapPrompt",{name:c.name,n:start},choices.map(b=>[b.id,`${b.name} (${b.initiative})`]));
      const b = combat.combatants.get(id);
      await c.unsetFlag(ID,"pendingSwap");
      if (!b || !allies(c,b) || !valid()) continue;
      const end = b.initiative;
      if (!await decide(b.actor,"alert","allyPrompt",{a:c.name,b:b.name,x:start,y:end},[["yes",label("agree")]])) continue;
      if (!valid() || c.initiative !== start || b.initiative !== end || !allies(c,b)) {warn("changed");continue;}
      await combat.updateEmbeddedDocuments("Combatant",[{_id:c.id,initiative:end},{_id:b.id,initiative:start}],{turnEvents:false});
      await message(c.actor,"swapped",{a:c.name,b:b.name,x:end,y:start});
    }
  });
});

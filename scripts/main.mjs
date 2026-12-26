import {ID,rules,t,loadLanguage} from "./common.mjs";
import {registerRequests} from "./requests.mjs";
import {registerDice} from "./initiative.mjs";
import {registerMedic,battleMedic} from "./medic.mjs";
import {registerDefenses} from "./defenses.mjs";
import {registerMastery,translateMasterySetting} from "./mastery.mjs";
import {registerAgathys} from "./agathys.mjs";
import {registerReactions} from "./reactions.mjs";
import {registerReactionAC,translateReactionACSetting} from "./reaction-ac.mjs";
import {registerDamageCards} from "./damage-cards.mjs";
import {registerEldritchSmite} from "./eldritch-smite.mjs";
Hooks.once("init",() => {
  if (game.release.generation !== 13 || game.system.id !== "dnd5e" || !game.system.version.startsWith("5.")) return;
  for (const key of rules) game.settings.register(ID,key,{name:"RulesQoL."+key,scope:"world",config:true,type:Boolean,default:true});
  registerRequests();
  registerDamageCards();
  registerEldritchSmite();
  registerDice();
  registerMedic();
  registerDefenses();
  registerAgathys();
  registerReactions();
  registerReactionAC();
  registerMastery();
  game.modules.get(ID).api = {battleMedic,localize:t};
  Hooks.once("ready",async () => {
    await loadLanguage();
    translateMasterySetting();
    translateReactionACSetting();
    // Use the resolved language, including partial community contributions, in world settings.
    for (const key of rules) game.settings.settings.get(ID+"."+key).name = t(key);
  });
});

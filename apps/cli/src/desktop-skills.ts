import { dependencyRequest } from "./dependency-service.js";
import fs from "node:fs/promises";
import type { JsonObject } from "@skill-flow/shared-types/protocol";
import { getStateRoot, getTargetScanRoots } from "@skill-flow/integration/utils/constants";
import { StateStore } from "@skill-flow/storage/state-store";
import { auditConfigLimit, auditFork, parseConfig, readAuditDocument } from "@skill-flow/query/fork-audit";
import { modifiedSkills, rule } from "@skill-flow/query/invocation";
import { replace } from "@skill-flow/query/codex-policy";
import { checkExternal } from "./commands/external-check.js";
import { providers, planInstall, runInstall, toolDirs, type Provider } from "./commands/external-install.js";
import { checks, digest, reviewedConfig } from "./commands/package-config.js";
import { packagePreview, applyPackage } from "./commands/external-package.js";

function text(v: unknown) {
  if (typeof v !== "string" || !v.trim() || v.length > 4096) throw Error("请填写完整的名称或地址。");
  return v.trim();
}
const normalize = (s: string) => s.toLowerCase().replace(/^https:\/\/github\.com\/|^git@github\.com:/,"").replace(/\.git$|\/$/,"");

async function upstream(store: StateStore, input: JsonObject) {
  const id = text(input.id);
  const state = await store.readStateReadonly();
  const source = state?.manifest.sources.find(s => s.id === id);
  const lock = state?.lockFile.sources[id];
  if (!state || !source || !lock || source.kind !== "git" || source.ownership === "external" || lock.ownership === "external" ||
    /^(\/|file:)/.test(source.locator)) throw Error("此来源没有可比较的远程订阅。");
  const { file, raw } = await readAuditDocument(store, id);
  const config = raw !== null ? JSON.parse(raw) : { sourceId:id, locator:source.locator, comparisons:[] };
  const checked = parseConfig(config,id,source.locator);
  const token = digest(JSON.stringify([id,source.locator,raw]));
  if (input.op === "saveUpstream") {
    if (input.token !== token) throw Error("配置已变化，请重新打开。");
    const name = text(input.name);
    const comparisons = checked.comparisons.map(x=>x.name);
    const direct = name === "upstream";
    config.comparisons ??= [];
    if (direct && input.add === true && (checked.explicit || checked.expected)) throw Error("已有直接上游。");
    if (!direct && input.add !== true && !comparisons.includes(name)) throw Error("找不到对照。");
    if (input.remove === true) {
      if (direct) { delete config.upstream; delete config.parentBaseline; }
      else config.comparisons = config.comparisons.filter((item:{name:string})=>item.name !== name);
    } else {
      const row = {url:text(input.url),ref:text(input.ref),...(input.platform ? {platform:text(input.platform)} : {}),
        ...(input.baseline ? {baseline:text(input.baseline)} : {})};
      if (direct) {
        if (input.native === true) { delete config.upstream; config.parentBaseline = row; }
        else { delete config.parentBaseline; config.upstream = row; }
      } else {
        if (input.add === true && comparisons.includes(name)) throw Error("名称已使用。");
        const pos = comparisons.indexOf(name);
        const scope = checked.comparisons[pos]?.path;
        config.comparisons[pos < 0 ? comparisons.length : pos] = {name,...row,...(scope ? {path:scope} : {})};
      }
    }
    const validated = parseConfig(config,id,source.locator);
    if (validated.explicit && [source.locator, "https://github.com/"+source.locator].map(normalize)
        .includes(normalize(validated.explicit.remote.url))) throw Error("不能将自身设为上游。");
    const output = JSON.stringify(config, null, 2) + "\n";
    if (Buffer.byteLength(output) > auditConfigLimit) throw Error("上游配置过大，请减少对照。");
    await replace(file, raw, output);
    return { saved:true };
  }
  const result = await auditFork(store,id,config);
  const points = [...(result.upstream ? [result.upstream] : []),...result.comparisons].map(point => ({
    ...point, platform: (point.name === "upstream" ? checked.explicit ?? checked.expected :
      checked.comparisons.find(p => p.name === point.name))?.remote.platform ?? "",
  }));
  return { ...result, token, points, changed:points.filter(p=>p.change==="changed").length,
    unknown:points.filter(p=>p.change==="unknown").length+Number(!!result.reason && !result.upstream) };
}

async function tool(store: StateStore, input: JsonObject) {
  const q = normalize(text(input.query));
  const id = (Object.keys(providers) as Provider[]).find(k=>[k,providers[k].source.toLowerCase(),providers[k].bin].includes(q) ||
    q.replace(/ /g,"-")===k);
  const ego = ["ego","ego-lite","ego lite","ego-browser","citrolabs-ego-lite","citrolabs/ego-lite","https://lite.ego.app"].includes(q);
  const docId = ego ? "ego-lite" : id ?? q;
  const state = await store.readStateReadonly();
  const entries = state?.manifest.sources ?? [];
  const reference = ego ? "citrolabs/ego-lite" : id ? providers[id].source.toLowerCase() : q;
  const matches = entries.filter(s=>s.id===docId || s.id===reference.replaceAll("/", "-") || normalize(s.locator)===reference);
  // A unique personal fork can explain distribution state, never authorize an install.
  const forks = id ? entries.filter(s=>normalize(s.locator).split("/").at(-1)===reference.split("/").at(-1)) : [];
  const source = matches.length === 1 ? matches[0] : !matches.length && forks.length === 1 ? forks[0] : undefined;
  const active = state?.lockFile.projections.filter(p=>p.sourceId===source?.id && p.status==="active").length ?? 0;
  const status = source
    ? "已有来源 " + source.id + (source.enabled ? "，" : "，未启用，") +
      (active ? active + " 个有效分发记录。" : "尚未分发。")
    : "未找到对应的分发来源。";
  const common = {matched:true,sourceId:source?.id};
  const validId = /^[a-z0-9][a-z0-9._+-]{0,150}$/i.test(docId);
  const doc = validId ? await reviewedConfig(docId).catch((e:NodeJS.ErrnoException)=>{
    if(e.code==="ENOENT") return null;
    throw Error("本地软件清单未通过核对。");
  }) : null;
  if (ego && !doc) {
    const appPath = "/Applications/ego lite.app";
    const present = await fs.lstat(appPath).then(()=>true).catch((e:NodeJS.ErrnoException)=>{
      if(e.code==="ENOENT")return false;throw e;
    });
    return {...common,title:"Ego Lite",message:(present?"已找到应用。":"未确认已有应用。")+status+
      "应用身份尚未核实，不能安装、接管或升级。",detail:appPath};
  }
  if (doc) {
    const {config,review} = doc;
    const title = config.package;
    if ((id && config.package !== id) || (ego && (config.package !== "ego-lite" || !config.app))) {
      throw Error("清单与工具名称不符。");
    }
    if (config.git) return {...common,title,message:"此工具由指定 Git 来源管理。请在命令行核对提交和本地技能。",
      detail:[config.source,"skill-flow external package "+docId+" --json"].join("\n")};
    if (!input.review) return {...common,title,message:"找到本地软件清单。先核对安装记录，不安装或更改文件。",
      detail:[doc.file,config.source,...checks(config).map(args=>[config.manager,...args].join(" "))].join("\n"),next:"核对安装记录",review};
    if (input.review!==review) throw Error("清单已更改，请重新核对。");
    const options = {action:input.action==="adopt"?"adopt":"install",review};
    const {plan} = await packagePreview(docId,options);
    const receipt = plan.before.owner;
    const evidence = (receipt.state === "installed" ? "已登记 " + (receipt.version ?? "版本未知") + "。" :
      receipt.state === "absent" ? "未找到登记记录。" : "无法核实登记。") +
      (plan.before.app && plan.before.app.identity !== "missing" ? "应用已存在。" : "") +
      (plan.before.cli.some(c=>c.lookup.selected) ? "已找到命令行工具。" : "") + status;
    if (plan.reason === "app-identity-unverified") {
      return {...common,title,message:evidence+"无法核实应用身份，不能重复安装、登记或升级。"};
    }
    if (input.confirm) {
      if (plan.reason!=="ready" || !plan.confirmation && !plan.adoptionConsent ||
          text(input.confirm)!==(plan.adoptionConsent??plan.confirmation) || (await reviewedConfig(docId)).review!==review) throw Error("计划变化，未执行。");
      const after = await applyPackage(config,plan,options.action);
      if(after.code===1) throw Error("操作未完成，请检查安装记录，不会重试或清理。");
      return {...common,title,message:"已执行并复查。"+(after.code===3?"仍有项目需要核实。":"已找到登记记录。")+status+
        "本次未分发技能。"+(source?"可在来源中单独选择分发位置。":"请单独导入技能。")};
    }
    if(plan.reason==="unmanaged-app-needs-separate-consent")return {...common,title,review,action:"adopt",next:"查看登记范围",message:evidence+"只可单独申请登记，不重复安装。"};
    const token=plan.adoptionConsent??plan.confirmation;
    const adopt=options.action==="adopt";
    return {...common,title,review,action:options.action,confirm:token,
      message:evidence+(token?(adopt?"将申请登记已有应用。若遭拒绝，立即停止，不会替换。":"将安装到本机，可能下载依赖。不会同时分发技能。"):
       plan.reason==="already-registered"?"无需重复安装。技能需单独选择分发位置。":"无法核实身份或已有文件的归属，已停止。"),
      detail:[plan.executable,...plan.args].join(" "),next:token?(adopt?"单独确认登记":"安装程序"):null};
  }
  if (!id) return {matched:false};
  const provider=providers[id];
  const roots=[...getTargetScanRoots("codex"),...getTargetScanRoots("claude-code")];
  const checked=await checkExternal(id,{entry:"desktop",binDir:toolDirs(),skillRoot:roots,skill:[...provider.skills]});
  const cli=checked.installation;
  const skill=checked.skills[0]!;
  const title=provider.bin;
  const fact="程序 "+(cli.selected?cli.version??"版本未知":"未找到")+" · 技能 "+(skill.deployment.selected?skill.deployment.selected.version??"版本未知":"未找到")+"。"+status;
  const part=cli.selected?"skills":"program";
  if (input.done || (input.installed && !cli.selected) || cli.selected?.problem || cli.shadowed.length ||
      checked.skills.some(s=>s.deployment.selected || s.deployment.shadowed.length) || (cli.selected && !cli.version)) {
    return {...common,title,message:fact+"实际调用未验证。请先核对已有文件。"};
  }
  const plan=await planInstall(id,{part,scope:"global",skill:id==="gws"?[...provider.skills]:[]});
  if(!plan.executable || (cli.selected && id==="agent-reach" && plan.executable!==cli.selected.realPath)) return {...common,title,message:fact+"无法核实所需工具，已停止。"};
  const confirm=digest(JSON.stringify([plan.confirmation,checked.installation,checked.skills]));
  if(input.confirm){
    if(!plan.confirmation || input.confirm!==confirm || input.action!==part)throw Error("安装计划已改变，请重新检查。");
    await runInstall(plan);
    return tool(store,{query:q,done:part==="skills",installed:part==="program"});
  }
  return {...common,title,confirm,action:part,next:cli.selected?"确认分发技能":"安装程序",detail:[plan.executable,...plan.args].join(" "),
    message:fact+(cli.selected?(id==="agent-reach"?"将分发技能并启用默认渠道。":"将分发随附技能。"):"仅安装程序，之后需单独确认技能分发。")};
}

export async function desktopSkills(input: JsonObject) {
  const store = new StateStore(getStateRoot());
  switch(input.op) {
    case "dependencies": {
      const fields = Object.fromEntries(["skill","program","target","role","confirm","npm","bin","prefix"]
        .filter(key => input[key] !== undefined).map(key => [key, text(input[key])]));
      const data = await dependencyRequest({ action: text(input.action), ...fields });
      if ("confirmation" in data) {
        if ("plan" in data && data.plan === null) {
          return { confirmation: null, summary: [data.package, data.current, "已是最新，无需升级。"].join(" "),
            details: JSON.stringify(data, null, 2) };
        }
        const summary = "plan" in data
          ? [data.package, data.current, "→", data.latest ?? data.update, "\n", data.instance, "\n",
              data.plan.executable, ...data.plan.args, ...(data.prefix ? ["--prefix", data.prefix] : []),
              "\n", data.plan.impact, "\n", data.reason].join(" ")
          : [data.config.package, "current" in data ? data.current : "", "\n", data.instance, "\n",
              data.config.manager, data.config.source, "\n", data.config.managerSha256,
              "\n", "将保存引用，后续检查技能时会调用该管理器。"].join(" ");
        return { confirmation: data.confirmation, summary, details: JSON.stringify(data, null, 2) };
      }
      return data;
    }
    case "modified": return {groups:await modifiedSkills(store)};
    case "rule": return rule(store,text(input.id));
    case "toggle": return store.withMutationLock(()=>rule(store,text(input.id),text(input.action),text(input.token)));
    case "upstream": return upstream(store,input);
    case "saveUpstream": return store.withMutationLock(()=>upstream(store,input));
    case "tool": return input.confirm ? store.withMutationLock(()=>tool(store,input)) : tool(store,input);
    default: throw Error("未知操作。");
  }
}

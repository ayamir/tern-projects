import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { readProfiles, TRIAGER_PROFILE, type Profile } from "../config.ts";
import { readText, sha256, splitFront } from "../lib.ts";
import { resolveRepoPath, type Project, type ProjectSettings } from "../project.ts";
import { hasQuotaPool } from "../quota.ts";
import { file as threadFile, load as loadThread } from "../thread-records.ts";
import { resolveWorkerGrant, workerBindingProblems } from "../worker-permissions.ts";
import { markdownLines, markdownTargets, profileNamespaces, profileReferences } from "./governance/markdown.ts";
import { familyOf } from "./pr.ts";

type Rule = "B1" | "B2" | "B3" | "B4" | "B5";
export interface GovernanceAlert {
  id: string;
  rule: Rule;
  severity: "warning";
  title: string;
  detail: string;
  path: string;
  prompt: string;
}

const projectFile = "PROJECT.md";
const limits = { governance_memory_bytes: 3072, governance_tasks_bytes: 8192, governance_rules_bytes: 10240 };
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const missingTarget = (error: unknown) => isMissing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR";
type Report = (rule: Rule, path: string, title: string, detail: string, action: string, key?: string) => void;

function checkRegistration(project: Project, settings: ProjectSettings, profiles: Map<string, Profile> | undefined, report: Report) {
  const repoAction = "核对仓库路径和仓库 ID，更新 PROJECT.md 中对应的登记。";
  const binding = (detail: string) => report("B1", projectFile, "工作流或授权无法绑定", detail,
    "核对 PROJECT.md 的仓库、资源、工作流输入和项目授权。");
  for (const { path } of settings.repos) {
    try {
      if (!path.trim() || !statSync(resolveRepoPath(path), { throwIfNoEntry: false })?.isDirectory()) {
        report("B1", projectFile, "登记的仓库目录不存在", path || "仓库路径为空", repoAction);
      }
    } catch (error) { report("B1", projectFile, "无法读取登记的仓库", (error as Error).message, repoAction, path); }
  }
  try { workerBindingProblems(settings).forEach(binding); }
  catch (error) { binding((error as Error).message); }
  const client = profiles?.get(settings.thread_profile)?.agent;
  const legacy = project.legacy;
  for (const { path } of settings.repos) {
    // The launch and its brief use this same resolver. Preflight never creates a launch or grant.
    try { resolveWorkerGrant(settings, { repo: path }, { legacy, client }); }
    catch (error) { binding((error as Error).message); }
  }
}

function checkProfiles(settings: ProjectSettings, profiles: Map<string, Profile>, configPath: string, report: Report) {
  const enabled = new Set([settings.coordinator_profile, settings.thread_profile, ...settings.coordinator_profiles, ...settings.thread_profiles]);
  for (const name of enabled) {
    const profile = profiles.get(name);
    if (!profile) {
      report("B2", projectFile, "启用的档位不存在", `${name} 未在 config.json 中登记`,
        "从项目档位列表移除该名称，或在 config.json 中恢复正确的档位。", name);
      continue;
    }
    const { agent, model, quota_provider, quota_model } = profile;
    // The built-in Triager may inherit a client default with no model ID until launch.
    if (!(name === TRIAGER_PROFILE && model === undefined) && !familyOf(agent, model)) {
      report("B2", configPath, "档位的模型未登记路由", `${name} · ${agent}/${model ?? "未指定模型"}`,
        "选择显式指定模型且已登记路由的档位，或核实后在 ROUTES 登记该模型。", name);
    }
    if (!hasQuotaPool(profile)) {
      report("B2", configPath, "档位无法匹配额度池", `${name} · ${quota_provider}/${quota_model ?? model ?? "未指定模型"}`,
        "核对 quota_provider 和 quota_model，使用该额度来源支持的模型池。", name);
    }
  }
}

function checkTasks(project: Project, text: string, path: string, report: Report) {
  const attached = new Set<string>();
  for (const line of markdownLines(text, false)) {
    if (line.code || !/^\s*-\s+\[ \]\s/.test(line.text)) continue;
    for (const [, id] of line.text.matchAll(/·[ \t]+(t-\d{4,})(?![\w-])/g)) attached.add(id);
  }
  for (const id of attached) {
    const action = "核对任务是否完成。勾选已完成任务，或更新仍待处理任务的线程编号。";
    if (!existsSync(threadFile(project, id, "json"))) {
      report("B3", path, "未完成任务关联的线程不存在", id, action);
      continue;
    }
    try {
      if (loadThread(project, id).status === "resolved") report("B3", path, "未完成任务关联的线程已结案", id, action);
    } catch (error) { report("B3", path, "无法读取任务关联的线程", `${id} · ${(error as Error).message}`, action, id); }
  }
}

function checkMarkdown(project: Project, path: string, text: string, profiles: Map<string, Profile> | undefined,
  namespaces: Set<string>, report: Report) {
  const fullPath = project.path(path);
  for (const line of markdownLines(text)) {
    if (!line.code) {
      for (const target of markdownTargets(line.text, fullPath)) {
        const localPath = relative(project.dir, target);
        const detail = localPath === ".." || localPath.startsWith(".." + sep) ? target : localPath;
        try {
          if (statSync(target, { throwIfNoEntry: false })?.isFile()) continue;
        } catch (error) {
          if (!missingTarget(error)) {
            report("B4", path, "无法核对文档链接", `${detail} · ${(error as Error).message}`, "核对链接和目标文件的读取权限。", target);
            continue;
          }
        }
        report("B4", path, "文档链接指向缺失的文件", detail, "更新链接目标，或补回仍需引用的文件。");
      }
    }
    if (!profiles) continue;
    for (const name of profileReferences(line, namespaces)) {
      if (!profiles.has(name)) report("B4", path, "文档引用了已不存在的档位", name, "核对现有档位名称，更新仍在使用的说明。");
    }
  }
}

function checkFiles(project: Project, settings: ProjectSettings | undefined, profiles: Map<string, Profile> | undefined, report: Report) {
  const limit = (key: keyof typeof limits) => {
    const value = settings?.[key];
    if (value === undefined) return limits[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    report("B5", projectFile, "治理文件体积阈值无效", `${key} 必须是正整数（字节）`, "设置有效的字节数，或删除该字段以使用默认阈值。");
    return limits[key];
  };
  const memoryLimit = limit("governance_memory_bytes"), taskLimit = limit("governance_tasks_bytes"), ruleLimit = limit("governance_rules_bytes");
  const rel = (file: string) => relative(project.dir, file);
  const memory = rel(project.recordPath("MEMORY.md")), tasks = rel(project.recordPath("TASKS.md"));
  const activeMd = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(entry => (entry.isFile() || entry.isSymbolicLink())
        && /\.md$/i.test(entry.name) && !/^archive/i.test(entry.name)).map(({ name }) => rel(join(dir, name))).sort();
    } catch (error) {
      if (!isMissing(error)) report("B4", rel(dir), "无法列出治理文档", (error as Error).message, "核对目录及读取权限。", "read");
      return [];
    }
  };
  const rules = [...activeMd(project.recordPath("memory")), ...activeMd(project.path("scratch", "briefs"))];
  const namespaces = profileNamespaces(profiles?.keys() ?? []);
  const check = (path: string, max?: number, markdown = true) => {
    const fullPath = project.path(path);
    try {
      const stat = statSync(fullPath, { throwIfNoEntry: false });
      if (!stat?.isFile()) return;
      if (max !== undefined && stat.size > max) {
        report("B5", path, "治理文件超过体积阈值", `${stat.size} 字节，阈值 ${max} 字节`,
          "将长期内容移到独立文件或归档，保留当前工作所需的摘要和索引。", "size");
      }
      if (!markdown) return;
      const content = readText(fullPath);
      const body = path === projectFile ? splitFront(content)?.body ?? content : content;
      if (path === tasks) checkTasks(project, body, path, report);
      checkMarkdown(project, path, body, profiles, namespaces, report);
    } catch (error) {
      if (!isMissing(error)) report(markdown ? "B4" : "B5", path, "无法检查治理文件", (error as Error).message, "核对文件路径及读取权限。", "read");
    }
  };
  check(projectFile);
  check(memory, memoryLimit);
  check(tasks, taskLimit);
  for (const path of rules) check(path, ruleLimit);
  check("scratch/arch-rootcause/common-rules.md", ruleLimit, false);
}

// One current observation of the project. No writes, external requests or model calls.
export function checkGovernance(project: Project): GovernanceAlert[] {
  const alerts = new Map<string, GovernanceAlert>();
  const report: Report = (rule, path, title, detail, action, key = detail) => {
    const id = `${rule}-${sha256(JSON.stringify([path, title, key])).slice(0, 24)}`;
    alerts.set(id, { id, rule, severity: "warning", title, detail, path,
      prompt: `[${rule}] ${title}\n文件：${path}\n问题：${detail}\n建议：${action}` });
  };
  const configPath = join(project.root, "config.json");
  let config: ReturnType<typeof readProfiles> | undefined, settings: ProjectSettings | undefined;
  try { config = readProfiles(project.root); }
  catch (error) { report("B2", configPath, "无法读取档位配置", (error as Error).message, "修正 config.json 中的档位配置。", "config"); }
  try { settings = project.readSettings(config?.defaults).settings; }
  catch (error) { report("B1", projectFile, "无法读取项目配置", (error as Error).message, "修正 PROJECT.md 的项目配置。", "settings"); }
  if (settings) {
    checkRegistration(project, settings, config?.profiles, report);
    if (config) checkProfiles(settings, config.profiles, configPath, report);
  }
  checkFiles(project, settings, config?.profiles, report);
  return [...alerts.values()].sort((first, second) => first.rule.localeCompare(second.rule));
}

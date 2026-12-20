import { basename } from "node:path";
import { list as listClaims } from "./claims.ts";
import { host, readText } from "./lib.ts";
import { prefix, repoIds, type Project } from "./project.ts";
import { isDeferred, isOpen, list as listThreads } from "./thread-records.ts";

const BRIEF_BYTES = 4095; // The same text is embedded in tp chat and printed with its final newline.
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const oneLine = (text: string): string => text.trim().replace(/\s+/g, " ");

function clip(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  let used = bytes("…"), end = 0;
  for (const char of text) {
    used += bytes(char);
    if (used > limit) break;
    end += char.length;
  }
  return text.slice(0, end) + "…";
}

function section(title: string, lines: string[], budget: number, overflow: string): string {
  const heading = `\n${title}\n`;
  if (!lines.length) return heading + "- 无\n";
  const content = lines.join("\n") + "\n";
  if (bytes(heading) + bytes(content) <= budget) return heading + content;
  let used = bytes(heading) + bytes(overflow) + 1;
  const visible = [];
  for (const line of lines) {
    used += bytes(line) + 1;
    if (used > budget) break;
    visible.push(line);
  }
  return heading + [...visible, overflow].join("\n") + "\n";
}

function localRefs(path: string, deadline: number) {
  // Bound the entire pass as well as each git read. Remote-tracking refs are already on disk.
  const timeout = Math.min(150, Math.ceil(deadline - performance.now()));
  if (timeout <= 0) return;
  const read = host.shell("git for-each-ref --format='%(HEAD)%09%(refname)%09%(objectname)%09%(upstream)' refs/heads/ refs/remotes/", path, undefined, timeout);
  if (!read.ok) return;
  const refs = read.stdout.trimEnd().split("\n").filter(Boolean).map((row) => {
    const [head, ref, oid, upstream] = row.split("\t");
    const remote = ref.startsWith("refs/remotes/");
    return { head: head === "*", ref, oid: oid.slice(0, 10), upstream, remote, name: ref.replace(/^refs\/(heads|remotes)\//, "") };
  });
  const head = refs.find((ref) => ref.head);
  const priority = (ref: typeof refs[number]): number => ref.head || ref.ref === head?.upstream ? 0
    : /(?:^|\/)(main|master|develop|HEAD)$/.test(ref.name) ? 1 : 2;
  refs.sort((a, b) => priority(a) - priority(b));
  const pointers = [...refs.filter((ref) => !ref.remote).slice(0, 2), ...refs.filter((ref) => ref.remote).slice(0, 2)];
  return { branch: head?.name, pointers: pointers.map(({ name, oid }) => `${clip(name, 100)}@${oid}`) };
}

export function brief(project: Project): string {
  const { settings } = project.readSettings();
  const slug = project.slug, memory = project.recordPath("MEMORY.md");
  const names = new Map(repoIds(settings.repos).map((id, i) => [settings.repos[i].path, id]));
  const nameOf = (repo: string): string => names.get(repo) ?? (names.has(repo) ? repo : basename(repo));
  const tools = [settings.local_test_runtime && "tp-host-test", settings.ide_test_runtime && "tp-ide-test",
    settings.release_packaging && "tp-release-pack"].filter(Boolean);
  const header = [
    `# ${clip(oneLine(project.displayName(settings)), 160)} · ${slug}`,
    `目标 · ${clip(oneLine(settings.goal), 220) || "未填写"}`,
    `TP 命令前缀 · ${clip(prefix(project.root), 512)}`,
    `项目规则 · ${clip(project.path("PROJECT.md"), 512)}`,
    `永久记忆 · ${clip(memory, 1024)}`,
    `测试脚手架 · ${[...tools, '使用简报给出的工作目录和短 $TMPDIR'].join(" · ")}`,
  ].join("\n") + "\n";
  const footer = [
    "", `登记 · tp claim ${slug} --repo PATH_OR_ID --branch NAME --note TEXT`,
    `释放 · tp unclaim ${slug} ID`, `交棒 · tp submit-pr ${slug} PR_URL --author-family codex|claude|gemini`,
    `查看完整上下文 · tp context ${slug}`, "",
  ].join("\n");

  const deadline = performance.now() + 600;
  const refs = new Map(settings.repos.map(({ path }) => [path, localRefs(path, deadline)]));
  const scope = (repo: string, branch: string | undefined): string => repo
    ? [clip(nameOf(repo), 112), branch && clip(oneLine(branch), 120)].filter(Boolean).join(" · ") : "独立目录";
  const threads = listThreads(project).filter((thread) => isOpen(thread) && !isDeferred(thread)).reverse().map((thread) => {
    const branch = thread.branch || (thread.kind === "checkout" ? refs.get(thread.repo)?.branch : undefined);
    const label = thread.interactive ? " · 手工会话" : "";
    return `- ${thread.id}${label} · ${scope(thread.repo, branch)} · ${clip(oneLine(thread.title), 90)}`;
  });
  const claims = listClaims(project).toReversed().map(({ id, repo, branch, owner, note }) =>
    [`- ${id}`, scope(repo, branch), owner && clip(oneLine(owner), 48), clip(oneLine(note), 90)].filter(Boolean).join(" · "));
  const repos = settings.repos.map(({ path }) => {
    const pointers = refs.get(path)?.pointers;
    const label = `${clip(nameOf(path), 90)} (${clip(path, 160)})`;
    return `- ${label} · ${pointers?.length ? clip(pointers.join(" · "), 210) : "无可读分支指针"}`;
  });
  const budget = BRIEF_BYTES - bytes(header) - bytes(footer);
  const quarter = Math.floor(budget / 4);
  const occupancy = section("活跃线程", threads, quarter, "… 已省略部分线程，见完整上下文")
    + section("外部手工声明", claims, quarter, `… 已省略部分声明，运行 tp claims ${slug}`)
    + section("仓库与分支指针", repos, quarter, "… 已省略部分仓库，见项目规则");
  const memoryExcerpt = section("记忆摘要", readText(memory).trim().split(/\r?\n/).filter(Boolean), budget - bytes(occupancy), "… 已省略后续记忆，见上方文件");
  return header + occupancy + memoryExcerpt + footer;
}

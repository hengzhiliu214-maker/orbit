import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentPermissionRequest } from "../shared/types.ts";

/** ACP-private facts. Never spread these into a request, activity or ledger row. */
export type ApprovalFacts = { rawInput: unknown; toolName?: string };
type Scope = {
  accepts: (path: string, operation: "read" | "write" | "list") => boolean;
  routineScript: (name: "build" | "test") => boolean;
};

const credential = /password|passwd|credential|secret|token|api[_-]?key|private[_ -]?key|authorization|bearer\s|id_(rsa|ed25519|dsa|ecdsa)|keychain|(?:^|[./_-])(?:auth|keys?|cert|env|cookie[s]?|oauth|vault|netrc|kubeconfig)(?:[./_-]|$)|\.pem\b|\.p12\b|\.key\b|\.jks\b|sk-[\w-]{12}|gh[pousr]_|AKIA[A-Z0-9]{16}|密码|密钥|凭据/i;
const conflictingAction = /\b(?:rm|unlink|remove|delete|upload|curl|wget|install|push|deploy|sudo|publish)\b|https?:\/\/|删除|移除|上传|推送|部署|安装/i;
const protectedPath = /(?:^|\/)(?:\.|Library(?:\/|$)|node_modules(?:\/|$)|(?:prod(?:uction)?|deploy|config|settings|infra|terraform|nginx|kubeconfig|dockerfile|compose|launchagents|launchdaemons|package(?:-lock)?\.json|makefile|scripts|hooks)(?:[._/-]|$))|[._-](?:prod(?:uction)?|config)(?:[._/-]|$)/i;
const directTests = new Set(["node --test", "node --test --import tsx", "vitest run"]);
const directBuild = new Set(["tsc --noEmit", "tsc", "vite build"]);

/** Only the server-selected cwd grants authority. Reject aliases, even for new files. */
export function workspaceScope(cwd: string): Scope {
  const accepts: Scope["accepts"] = (path, operation) => {
    try {
      if (!isAbsolute(cwd) || !path || path !== path.trim() || /[\\:\x00-\x1f~*?<>|]/.test(path)
        || path.split("/").includes("..") || path.includes("//")) return false;
      const root = realpathSync(cwd);
      if (!lstatSync(cwd).isDirectory() || root === realpathSync(homedir())
        || /^\/(?:Users|home|Volumes|tmp|private|private\/tmp|private\/var\/folders)?$/i.test(root)
        || /^\/(?:etc|sys|proc|dev|bin|sbin|usr|opt|boot|root|System|Library|Applications|private\/etc)(?:\/|$)/i.test(root)
        || /^\/(?:private\/)?var(?:$|\/(?!folders\/|tmp\/))/i.test(root)
        || protectedPath.test(root) || credential.test(root)) return false;
      const rel = relative(resolve(cwd), resolve(cwd, path));
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
      if (!rel) return operation === "list";
      const local = rel.split(sep).join("/");
      const target = join(root, rel);
      if (credential.test(local) || /(^|\/)\./.test(local)
        || (operation === "write" && (protectedPath.test(local) || /\.(?:sh|bat|cmd|ps1|plist|service|env)$/i.test(local)))) return false;
      let cursor = root;
      for (const part of rel.split(sep)) {
        cursor = join(cursor, part);
        const stat = lstatSync(cursor, { throwIfNoEntry: false });
        if (!stat) return operation === "write";
        if (stat.isSymbolicLink()) return false;
        if (cursor === target && operation !== "list") return stat.isFile() && stat.nlink === 1;
        if (!stat.isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  return {
    accepts,
    routineScript(name) {
      try {
        if (!accepts("package.json", "read") || lstatSync(join(cwd, ".npmrc"), { throwIfNoEntry: false })) return false;
        const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
        return !!scripts && !scripts["pre" + name] && !scripts["post" + name]
          && (name === "test" ? directTests : directBuild).has(scripts[name]);
      } catch {
        return false;
      }
    },
  };
}

function commandSummary(command: string, scope: Scope): string | undefined {
  if (!scope.accepts(".", "list") || !/^[a-zA-Z0-9_./ -]+$/.test(command)) return;
  if (["pwd", "ls", "ls -l", "git status", "git status --short", "git status -sb", "git diff --stat", "git diff --check", "git log -1 --oneline"].includes(command)) {
    return "查看 · " + command;
  }
  const file = /^(cat|head|tail|ls) ([a-zA-Z0-9_./][a-zA-Z0-9_./-]*)$/.exec(command);
  if (file && scope.accepts(file[2], file[1] === "ls" ? "list" : "read")) return "查看 · " + file[1];
  if (directTests.has(command) || (["npm test", "npm run test"].includes(command) && scope.routineScript("test"))) {
    return "测试 · " + command;
  }
  if (directBuild.has(command) || (command === "npm run build" && scope.routineScript("build"))) return "构建 · " + command;
}

/** Pure given the scope predicates. Undefined always means ask a person. */
export function approvalSummary(request: AgentPermissionRequest, facts: ApprovalFacts, scope: Scope): string | undefined {
  const raw = facts.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const input = raw as Record<string, unknown>;
  const only = (...keys: string[]) => Object.keys(input).every(key => keys.includes(key));
  const tool = facts.toolName?.toLowerCase();
  const known = (...names: string[]) => tool === undefined || names.includes(tool);
  // Labels may veto an inconsistent request, never grant authority.
  if (credential.test(request.title) || conflictingAction.test(request.title)
    || Object.values(input).some(value => typeof value === "string" && credential.test(value))) return;
  if (request.kind === "execute" && known("bash", "shell", "execute", "terminal", "runcommand")
    && only("command", "description", "timeout") && typeof input.command === "string"
    && (input.description === undefined || (typeof input.description === "string" && !conflictingAction.test(input.description)))
    && (input.timeout === undefined || Number.isSafeInteger(input.timeout))
    && !request.locations?.length) return commandSummary(input.command, scope);

  const pathKeys = ["path", "file_path", "filePath"].filter(key => Object.hasOwn(input, key));
  if (pathKeys.length !== 1) return;
  const key = pathKeys[0];
  const path = input[key];
  if (typeof path !== "string") return;
  const inScope = (op: Parameters<Scope["accepts"]>[1]) =>
    scope.accepts(path, op) && (request.locations ?? []).every(location => scope.accepts(location, op));
  // Only controlled categories, never filenames or extensions copied from the caller.
  const category = /\.(?:ts|tsx|js|jsx|py|go|rs|java)$/i.test(path) ? "源码"
    : /\.(?:md|txt|rst)$/i.test(path) ? "文档" : "文件";
  if (request.kind === "read" && known("read", "readfile") && only(key, "offset", "limit")
    && [input.offset, input.limit].every(n => n === undefined || Number.isSafeInteger(n)) && inScope("read")) return "读取工作区" + category;
  if (request.kind === "search" && known("ls") && only(key) && inScope("list")) return "查看工作区目录";
  if (request.kind !== "edit" && request.kind !== "write") return;
  if (known("write", "writefile") && only(key, "content") && typeof input.content === "string"
    && input.content.trim() && inScope("write")) return "写入工作区" + category;
  if (request.kind === "edit" && known("edit") && only(key, "old_string", "new_string", "replace_all")
    && typeof input.old_string === "string" && typeof input.new_string === "string" && input.new_string.trim()
    && (input.replace_all === undefined || typeof input.replace_all === "boolean") && inScope("write")) return "编辑工作区" + category;
}

import type * as acp from "@agentclientprotocol/sdk";
import {
  killBackgroundJobTool,
  listBackgroundJobsTool,
  readBackgroundOutputTool,
  releaseBackgroundJobTool,
  startBackgroundAgentTool,
  startBackgroundCommandTool,
  waitForBackgroundJobsTool,
} from "./background.js";
import { readPeerMessagesTool, sendPeerMessageTool } from "./peer-messages.js";
import { searchSessionsTool } from "./session-search.js";
import {
  listPeerSessionsTool,
  sendSessionMessageTool,
  setInboundPolicyTool,
  takePeerMessagesTool,
} from "./peer-sessions.js";
import {
  askUserTool,
} from "./ask-user.js";
import { editFileTool } from "./edit-file.js";
import { fetchUrlTool } from "./fetch-url.js";
import { findFilesTool } from "./find-files.js";
import { inspectEnvironmentTool } from "./inspect-environment.js";
import { listDirectoryTool } from "./list-directory.js";
import { readFileTool } from "./read-file.js";
import { runPackageScriptTool } from "./run-package-script.js";
import { runCommandTool } from "./run-command.js";
import { searchTextTool } from "./search-text.js";
import type { ToolEnvironment } from "./environment.js";
import type { ToolDefinition } from "./types.js";
import { writeFileTool } from "./write-file.js";

const TOOLS: ToolDefinition[] = [
  askUserTool,
  inspectEnvironmentTool,
  listDirectoryTool,
  findFilesTool,
  searchTextTool,
  readFileTool,
  fetchUrlTool,
  writeFileTool,
  editFileTool,
  runCommandTool,
  runPackageScriptTool,
  startBackgroundCommandTool,
  startBackgroundAgentTool,
  listBackgroundJobsTool,
  readBackgroundOutputTool,
  waitForBackgroundJobsTool,
  killBackgroundJobTool,
  releaseBackgroundJobTool,
  sendPeerMessageTool,
  readPeerMessagesTool,
  searchSessionsTool,
  listPeerSessionsTool,
  sendSessionMessageTool,
  takePeerMessagesTool,
  setInboundPolicyTool,
];

export function availableTools(
  caps: acp.ClientCapabilities | undefined,
  environment?: ToolEnvironment,
  options: { background?: boolean } = {},
): ToolDefinition[] {
  return TOOLS.filter((tool) => {
    if (tool.isAvailable)
      return tool.isAvailable({
        caps,
        environment,
        background: options.background,
      });
    return tool.requiredCapability?.(caps) ?? true;
  });
}

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

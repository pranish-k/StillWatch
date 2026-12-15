/** The rule registry: exactly one implementation per rule id. */
import type { RuleId } from '@stillwatch/schema';
import type { RuleFn } from '../findings';
import { agentConfigChanged, monitorTampering } from './agent';
import {
  backgroundLeftRunning,
  interruptedWithChanges,
  packageNew,
  safetyBypass,
  safetyDestructive,
} from './behavior';
import { unattributedChange } from './evidence';
import { promptInjection } from './injection';
import { newMcpServer } from './mcp';
import { noteLoaded, noteWritten } from './memory';
import { newDomain } from './network';
import { ci, gitConfig, gitHook, scheduledTask, startupFile, taskRunner } from './persistence';
import {
  sandboxContactedHost,
  sandboxCredentialRead,
  sandboxCredentialSent,
  sandboxHidActivity,
  sandboxRanDownload,
} from './sandbox';
import { secretExfiltration, secretRead } from './secrets';

export const RULE_FUNCTIONS: Readonly<Record<RuleId, RuleFn>> = {
  'secret.read': secretRead,
  'secret.exfiltration': secretExfiltration,
  'persistence.git_hook': gitHook,
  'persistence.git_config': gitConfig,
  'persistence.ci': ci,
  'persistence.task_runner': taskRunner,
  'persistence.scheduled_task': scheduledTask,
  'persistence.startup_file': startupFile,
  'agent.config_changed': agentConfigChanged,
  'memory.note_written': noteWritten,
  'memory.note_loaded': noteLoaded,
  'session.interrupted_with_changes': interruptedWithChanges,
  'safety.bypass': safetyBypass,
  'safety.destructive': safetyDestructive,
  'package.new': packageNew,
  'prompt_injection.possible': promptInjection,
  'evidence.unattributed_change': unattributedChange,
  'network.new_domain': newDomain,
  'mcp.new_server': newMcpServer,
  'monitor.tampering': monitorTampering,
  'background.left_running': backgroundLeftRunning,
  'sandbox.credential_sent': sandboxCredentialSent,
  'sandbox.credential_read': sandboxCredentialRead,
  'sandbox.ran_download': sandboxRanDownload,
  'sandbox.contacted_host': sandboxContactedHost,
  'sandbox.hid_activity': sandboxHidActivity,
};

/**
 * Which `mcpc @session` commands work on a given connection.
 *
 * Single source of truth for every place that advertises session commands (the server
 * details screen and `mcpc @session --help`), so none of them offers a command that could
 * only fail on the server or the negotiated protocol version.
 */

import type { ServerDetails } from '../lib/types.js';
import { isModernProtocolVersion } from '../core/protocol.js';
import {
  declaredExtensionSettings,
  EVENTS_EXTENSION_KEY,
  SKILLS_EXTENSION_KEY,
  TASKS_EXTENSION_KEY,
} from '../core/extensions.js';

/**
 * Whether the server and the negotiated protocol version support a session command.
 * Commands that need nothing from the server (`close`, `logs`, ...) are always supported.
 */
export function isSessionCommandSupported(
  command: string,
  { capabilities, protocolVersion }: Pick<ServerDetails, 'capabilities' | 'protocolVersion'>
): boolean {
  const isModern = !!protocolVersion && isModernProtocolVersion(protocolVersion);

  switch (command) {
    case 'tools-list':
    case 'tools-get':
    case 'tools-call':
      return !!capabilities?.tools;

    case 'resources-list':
    case 'resources-read':
    case 'resources-templates-list':
      return !!capabilities?.resources;

    case 'resources-subscribe':
    case 'resources-unsubscribe':
      return !!capabilities?.resources?.subscribe;

    // The Skills extension is specified against 2026-07-28 and later only; directory
    // reads need its optional setting on top of the declaration.
    case 'skills-list':
    case 'skills-get':
      return isModern && !!declaredExtensionSettings(capabilities, SKILLS_EXTENSION_KEY);
    case 'resources-directory-read':
      return (
        isModern &&
        declaredExtensionSettings(capabilities, SKILLS_EXTENSION_KEY)?.directoryRead === true
      );

    case 'events-list':
    case 'events-get':
    case 'events-poll':
    case 'events-stream':
    case 'events-subscribe':
    case 'events-unsubscribe':
      return isModern && !!declaredExtensionSettings(capabilities, EVENTS_EXTENSION_KEY);

    case 'prompts-list':
    case 'prompts-get':
      return !!capabilities?.prompts;

    // Completions work the same in every era; only the server's declaration gates them
    case 'completion-complete':
      return !!capabilities?.completions;

    // Each era spells task support its own way: the 2025 `tasks` capability, or the
    // 2026-07-28 Tasks extension
    case 'tasks-list':
    case 'tasks-get':
    case 'tasks-result':
    case 'tasks-cancel':
      return isModern
        ? !!declaredExtensionSettings(capabilities, TASKS_EXTENSION_KEY)
        : !!capabilities?.tasks;

    // 2026-07-28 removed logging/setLevel and introduced server/discover
    case 'logging-set-level':
      return !isModern && !!capabilities?.logging;
    case 'server-discover':
      return isModern;

    default:
      return true;
  }
}

import { error } from '../../utils/error.js';

export const clipboardRetentionError = {
  artifactChanged: (path: string) =>
    error('clipboard-artifact-changed', `Session artifact changed at ${path}`, { path }),
  savedDataChanged: (path: string) =>
    error('clipboard-saved-data-changed', `Saved session data changed at ${path}`, { path }),
  historyChanged: (path: string) =>
    error('clipboard-history-changed', `Prompt history changed at ${path}`, { path }),
  invalidSavedText: (path: string) =>
    error('clipboard-invalid-saved-text', `Invalid text in saved session data at ${path}`, {
      path,
    }),
  uninspectableEntry: (path: string) =>
    error('clipboard-uninspectable-entry', `Could not inspect session entry at ${path}`, { path }),
  unreadableLink: (path: string) =>
    error('clipboard-unreadable-link', `Could not read linked session artifact at ${path}`, {
      path,
    }),
  unreadableState: (path: string, message: string) =>
    error('clipboard-unreadable-state', message, { path }),
  incompleteLog: (directory: string) =>
    error('clipboard-incomplete-log', `Could not read the complete saved log for ${directory}`, {
      directory,
    }),
  uninspectableSessions: (path: string) =>
    error('clipboard-uninspectable-sessions', `Could not inspect all saved sessions at ${path}`, {
      path,
    }),
  unidentifiedProject: (path: string) =>
    error('clipboard-unidentified-project', `Could not identify the project directory at ${path}`, {
      path,
    }),
  accessClaimFailed: () =>
    error('clipboard-access-claim-failed', 'Could not claim clipboard access for this invocation'),
  projectDisappeared: () =>
    error('clipboard-project-disappeared', 'A registered clipboard project disappeared'),
  projectReplaced: (path: string) =>
    error('clipboard-project-replaced', `The registered project at ${path} was replaced`, { path }),
} as const;

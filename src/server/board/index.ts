import { launchHtml, launchCss, launchJs } from './launch.js';
import type { Launch } from '../../core/schema.js';
import { boardNotesCss, boardNotesJs } from '../boardNotes.js';
import { escapeHtml } from '../ui-shared.js';
import { boardV2Css } from './styles.js';
import { headerHtml, splashHtml, splashJs } from './chrome.js';
import { kpiSkeletonHtml, kpiJs } from './kpis.js';
import { sidebarHtml, sidebarJs } from './sidebar.js';
import { columnsHtml, columnsJs, modalsHtml, initJs, searchBarHtml, type BoardColumnDef } from './columns.js';
import { v1BudgetJs } from './v1Budget.js';

/** All statuses the data layer understands (order = board semantics). */
export const BOARD_COLUMNS: BoardColumnDef[] = [
  { key: 'open', label: 'Open' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'review', label: 'Review' },
  { key: 'done', label: 'Done' },
  { key: 'cancelled', label: 'Cancelled' },
];

/** The three lanes actually rendered as columns. */
export const ACTIVE_COLUMNS: BoardColumnDef[] = BOARD_COLUMNS.slice(0, 3);

/**
 * Board v2: glass dashboard rendered per request; all data arrives
 * via same-origin fetches + SSE. The single inline script is ordered so the
 * init sequence (initJs) runs after every module's definitions exist.
 */
export function renderBoardHtml(projectName = 'AgentMaestro Project', launch?: Launch, displayName = 'AgentMaestro'): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(displayName)} Board</title>
<link rel="icon" href="/logo.svg" type="image/svg+xml">
<style>${boardV2Css()}${boardNotesCss()}${launch ? launchCss() : ''}</style>
</head>
<body class="b2">
${splashHtml(displayName)}
${headerHtml(projectName, displayName)}
<main class="b2-body">
  <div class="b2-main">
    ${launchHtml(launch)}
    ${kpiSkeletonHtml()}
    ${searchBarHtml()}
    ${columnsHtml(ACTIVE_COLUMNS)}
  </div>
  ${sidebarHtml()}
</main>
${modalsHtml()}
${boardNotesJs()}
<script>${splashJs()}${launch ? launchJs() : ''}</script>
<script>${columnsJs({
    columns: BOARD_COLUMNS.map((c) => c.key),
    activeColumns: ACTIVE_COLUMNS.map((c) => c.key),
    projectName,
  })}${kpiJs()}${sidebarJs(v1BudgetJs)}${initJs()}</script>
</body>
</html>
`;
}

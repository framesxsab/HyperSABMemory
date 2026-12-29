import { client } from './dashboardClient.js';
import { styles } from './dashboardStyles.js';
import { renderers } from './dashboardRenderers.js';

export const dashboardPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HyperSABMemory</title>
<style>${styles}</style>
</head>
<body>
<a class="skip" href="#main" id="skip">Skip to content</a>
<aside id="sidebar">
  <div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true" fill="currentColor"><path d="M1 7 8 3v11l8-5v8L1 26zM31 25l-7 4V18l-8 5v-8l15-9z"/></svg><span>HyperSABMemory</span></div>
  <nav id="nav" aria-label="Workspace"></nav>
  <div class="foot"><div id="prefs"></div><div class="privacy" id="privacy"></div></div>
</aside>
<button hidden id="scrim" aria-label="Close navigation"></button>
<div class="frame" id="frame">
<header>
  <button class="plain" id="toggle" title="Toggle navigation" aria-label="Toggle navigation" aria-controls="sidebar"></button>
  <span id="folder"></span><strong id="workspace">Workspace</strong><code class="desktop muted" id="branch"></code>
  <div class="actions"><small class="desktop" id="updated"></small>
    <button class="plain" id="refresh-now" title="Refresh" aria-label="Refresh"></button>
    <label class="row muted"><input type="checkbox" id="auto-refresh-toggle" aria-label="Auto-refresh every 10 seconds">Auto<span class="desktop"> · 10s</span></label>
  </div>
</header>
<main id="main" tabindex="-1">
  <div class="title"><h1 tabindex="-1" id="title"></h1><p id="sub"></p></div>
  <p id="error" class="alert" role="alert" hidden></p>
  <div id="body"></div>
</main>
</div>
<dialog id="confirm" aria-labelledby="question"><h2 id="question">Roll back this workspace?</h2>
<p>This resets Git to <code id="hash"></code>. Uncommitted tracked changes will be discarded. Later commits will leave the current branch.</p>
<div class="actions"><button id="cancel" autofocus>Cancel</button><button class="danger" id="rollback">Discard changes and reset</button></div></dialog>
<div id="notice" role="status"></div>
<script>
${renderers}
${client}
</script>
</body></html>`;

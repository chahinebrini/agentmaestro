import { AgentCli, Role, type Config } from '../core/schema.js';
import { TEAM_TEMPLATES } from '../core/services/teamService.js';
import { escapeHtml } from './ui-shared.js';

/** Edit mode and empty state of the /team page. Uses the same API as the CLI. */
export function teamEditorCss(): string {
  return `
    .team-toolbar { flex-wrap: wrap; }
    .edit-only { display: none; }
    body.editing .edit-only { display: inline-block; }
    body.editing .node-top { padding-right: 56px; }
    body.editing .node-edit { opacity: 1; width: 26px; height: 26px; }
    .fit-btn.on { color: var(--text); border-color: var(--accent); }
    .team-empty { max-width: 860px; margin: 24px auto; padding: 0 16px; text-align: center; }
    .team-empty h1 { font-size: 22px; margin: 0 0 6px; }
    .team-empty p { color: var(--muted); margin: 0 0 18px; }
    .tpl-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; text-align: left; }
    .tpl { display: block; width: 100%; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); color: var(--text); font: 13px/1.45 var(--font-sans); text-align: left; cursor: pointer; }
    .tpl:hover, .tpl:focus-visible { border-color: var(--accent); }
    .tpl b { display: block; font-size: 14px; }
    .tpl span { display: block; color: var(--muted); font-size: 12px; margin-top: 4px; }
    dialog.te { width: min(460px, calc(100vw - 24px)); max-height: calc(100dvh - 32px); overflow-y: auto; padding: 18px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface); color: var(--text); font: 13px/1.4 var(--font-sans); }
    dialog.te::backdrop { background: rgba(0,0,0,.55); }
    dialog.te h2 { margin: 0 0 12px; font-size: 16px; }
    dialog.te label { display: block; margin-bottom: 10px; color: var(--muted); font-size: 12px; }
    dialog.te input, dialog.te select { display: block; box-sizing: border-box; width: 100%; min-height: 38px; margin-top: 4px; padding: 6px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font: 14px/1.3 var(--font-sans); }
    dialog.te .two { display: grid; grid-template-columns: 1fr 1fr; gap: 0 10px; }
    dialog.te .te-error { min-height: 0; margin: 4px 0 10px; color: #ff7b72; }
    dialog.te .te-error:empty { display: none; }
    dialog.te .te-buttons { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 6px; }
    dialog.te button { min-height: 38px; }
    dialog.te .te-danger { color: #ff7b72; margin-right: auto; }
    dialog.te .te-primary { color: #fff; background: #1f6feb; border-color: #1f6feb; }
    dialog.te .tpl-grid { grid-template-columns: 1fr; margin-bottom: 12px; }
    @media (max-width: 480px) { dialog.te .two { grid-template-columns: 1fr; } .team-toolbar .fit-btn { min-height: 36px; } }
  `;
}

function options(values: readonly string[]): string {
  return values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
}

function templateCards(): string {
  return `<div class="tpl-grid">${Object.entries(TEAM_TEMPLATES).map(([name, t]) =>
    `<button class="tpl" type="button" data-template="${escapeHtml(name)}"><b>${escapeHtml(name)}</b>${escapeHtml(t.summary)}<span>${t.agents.map((a) => escapeHtml(a.name)).join(', ')}</span></button>`).join('')}</div>`;
}

export function hasTeam(config: Config): boolean {
  return Object.keys(config.agents ?? {}).length > 0 || (config.org?.length ?? 0) > 0;
}

export function teamEmptyHtml(): string {
  return `<section class="team-empty" id="teamEmpty">
    <h1>Set up your team</h1>
    <p>Pick a template to start with. You can change names, roles and CLIs afterwards.</p>
    ${templateCards()}
  </section>`;
}

export function teamEditorToolbarHtml(): string {
  return `<button class="fit-btn edit-only" id="teAdd" type="button">Add agent</button>
    <button class="fit-btn edit-only" id="teTemplate" type="button">Template</button>
    <button class="fit-btn edit-only" id="teNames" type="button">Names</button>
    <button class="fit-btn" id="teToggle" type="button" aria-pressed="false">Edit team</button>`;
}

export function teamEditorDialogsHtml(): string {
  const buttons = (extra = '') => `<p class="te-error" role="alert"></p><div class="te-buttons">${extra}<button class="fit-btn" type="button" data-close>Cancel</button><button class="fit-btn te-primary" type="submit">Save</button></div>`;
  return `<dialog class="te" id="teAgent"><form method="dialog"><h2></h2>
    <label>Name<input name="name" maxlength="40" required autocomplete="off" spellcheck="false" /></label>
    <div class="two">
      <label>Role<select name="role">${options(Role.options)}</select></label>
      <label>CLI<select name="cli">${options(AgentCli.options)}</select></label>
      <label>Reports to<select name="parent"></select></label>
      <label>Model (shown only)<input name="model" maxlength="60" autocomplete="off" /></label>
    </div>
    <label>What it does<input name="title" maxlength="200" autocomplete="off" /></label>
    ${buttons('<button class="fit-btn te-danger" type="button" id="teRemove">Remove</button>')}
  </form></dialog>
  <dialog class="te" id="teRemoveDialog"><form method="dialog"><h2></h2>
    <label>Hand unfinished tasks to<select name="reassign"></select></label>
    <p class="te-error" role="alert"></p><div class="te-buttons"><button class="fit-btn" type="button" data-close>Cancel</button><button class="fit-btn te-danger" style="margin:0" type="submit">Remove agent</button></div>
  </form></dialog>
  <dialog class="te" id="teTemplateDialog"><form method="dialog"><h2>Replace the team with a template</h2>
    ${templateCards()}<p class="te-error" role="alert"></p><div class="te-buttons"><button class="fit-btn" type="button" data-close>Cancel</button></div>
  </form></dialog>
  <dialog class="te" id="teNamesDialog"><form method="dialog"><h2>Names</h2>
    <label>Display name<input name="displayName" maxlength="40" required /></label>
    <label>Owner<input name="owner" maxlength="40" required /></label>
    ${buttons()}
  </form></dialog>`;
}

export function teamEditorJs(): string {
  return `(function() {
    var $ = function(id) { return document.getElementById(id); };
    var team = null, current = null, stale = false;
    function editing(on) {
      document.body.classList.toggle('editing', on);
      $('teToggle').textContent = on ? 'Done' : 'Edit team';
      $('teToggle').classList.toggle('on', on);
      $('teToggle').setAttribute('aria-pressed', String(on));
      try { sessionStorage.setItem('teamEditing', on ? '1' : ''); } catch (_) {}
    }
    $('teToggle').addEventListener('click', function() { editing(!document.body.classList.contains('editing')); });
    try { if (sessionStorage.getItem('teamEditing')) editing(true); } catch (_) {}

    async function api(method, path, body) {
      var res = await fetch(path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      var data = await res.json().catch(function() { return {}; });
      if (!res.ok) throw new Error(data.error || data.message || 'Request failed');
      return data;
    }
    function showError(dialog, err) { dialog.querySelector('.te-error').textContent = err ? err.message : ''; }
    function open(dialog) { showError(dialog); dialog.showModal(); }
    function run(dialog, work) {
      work().then(function() { location.reload(); }).catch(function(err) { if (dialog) showError(dialog, err); else alert(err.message); });
    }
    function fill(select, entries, value) {
      select.replaceChildren.apply(select, entries.map(function(e) { var o = document.createElement('option'); o.value = e[0]; o.textContent = e[1]; return o; }));
      if (value != null) select.value = value;
    }
    function parents(except) {
      var root = team.org.find(function(n) { return !n.parentId; });
      return [['owner', root ? root.label : 'Owner']].concat(team.agents.filter(function(a) { return a.name !== except; }).map(function(a) { return [a.name, a.name]; }));
    }
    document.querySelectorAll('dialog.te').forEach(function(d) {
      d.addEventListener('close', function() { if (stale) location.reload(); });
      d.querySelectorAll('[data-close]').forEach(function(b) { b.addEventListener('click', function() { d.close(); }); });
    });

    async function openAgent(name) {
      team = await api('GET', '/team/data');
      current = team.agents.find(function(a) { return a.name === name; }) || null;
      var form = $('teAgent').querySelector('form'), el = form.elements;
      form.querySelector('h2').textContent = current ? 'Edit ' + current.name : 'Add agent';
      el.name.value = current ? current.name : '';
      el.role.value = current ? current.role : (team.agents.length ? 'implementer' : 'architect');
      el.cli.value = current && current.cli || (current ? 'other' : 'claude');
      el.model.value = current && current.model || '';
      el.title.value = current && current.description || '';
      var lead = team.agents.find(function(a) { return a.role === 'architect'; });
      fill(el.parent, parents(current && current.name), current ? (current.parent || 'owner') : (lead ? lead.name : 'owner'));
      if (!el.parent.value) el.parent.value = 'owner';
      $('teRemove').hidden = !current || current.role === 'architect';
      open($('teAgent'));
    }
    $('teAdd').addEventListener('click', function() { openAgent(null); });
    $('teAgent').querySelector('form').addEventListener('submit', function(e) {
      e.preventDefault();
      var el = e.target.elements, body = {};
      ['name', 'role', 'cli', 'parent', 'model', 'title'].forEach(function(key) {
        var value = el[key].value.trim();
        var before = !current ? '' : key === 'title' ? current.description || '' : key === 'parent' ? current.parent || 'owner' : current[key] || '';
        if (value !== before) body[key] = value;
      });
      run($('teAgent'), function() {
        return current ? api('PATCH', '/team/agents/' + encodeURIComponent(current.name), body) : api('POST', '/team/agents', body);
      });
    });
    $('teRemove').addEventListener('click', function() {
      var d = $('teRemoveDialog');
      d.querySelector('h2').textContent = 'Remove ' + current.name + '?';
      fill(d.querySelector('select'), [['', 'nobody (only without unfinished tasks)']].concat(parents(current.name).slice(1)));
      $('teAgent').close(); open(d);
    });
    $('teRemoveDialog').querySelector('form').addEventListener('submit', function(e) {
      e.preventDefault();
      var to = e.target.elements.reassign.value;
      run($('teRemoveDialog'), function() { return api('DELETE', '/team/agents/' + encodeURIComponent(current.name) + (to ? '?reassign=' + encodeURIComponent(to) : '')); });
    });

    $('teTemplate').addEventListener('click', function() { open($('teTemplateDialog')); });
    document.addEventListener('click', function(e) {
      var card = e.target.closest && e.target.closest('[data-template]');
      if (card) {
        var dialog = card.closest('dialog');
        run(dialog, function() { return api('POST', '/team/template', { name: card.dataset.template, force: !!dialog }); });
        return;
      }
      var pencil = e.target.closest && e.target.closest('.node-edit');
      if (!pencil) return;
      var agent = pencil.closest('.node').getAttribute('data-agent');
      if (agent) openAgent(agent); else openNames();
    });

    async function openNames() {
      team = await api('GET', '/team/data');
      var el = $('teNamesDialog').querySelector('form').elements, root = team.org.find(function(n) { return !n.parentId; });
      el.displayName.value = team.displayName;
      el.owner.value = root ? root.label : 'Owner';
      el.owner.disabled = !root;
      open($('teNamesDialog'));
    }
    $('teNames').addEventListener('click', openNames);
    $('teNamesDialog').querySelector('form').addEventListener('submit', function(e) {
      e.preventDefault();
      var el = e.target.elements;
      run($('teNamesDialog'), async function() {
        await api('PUT', '/team/display-name', { displayName: el.displayName.value });
        if (!el.owner.disabled) await api('PUT', '/team/owner', { label: el.owner.value });
      });
    });

    // Another window or the CLI changed the team: show it, but never discard input.
    window.teamChanged = function() {
      if (document.querySelector('dialog[open]')) { stale = true; return; }
      location.reload();
    };
  })();`;
}

// Homelab IP map: a quick reference of addresses and what runs on them,
// with a live "is it up?" check and optional UniFi data. Plain JS, no build step.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(method, url, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['content-type'] = 'application/json'; }
  const res = await fetch(url, opt);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3000);
}

const KINDS = {
  http: { label: 'HTTP', filter: 'web', port: 80 },
  https: { label: 'HTTPS', filter: 'web', port: 443 },
  ssh: { label: 'SSH', filter: 'ssh', port: 22 },
  rdp: { label: 'RDP', filter: 'rdp', port: 3389 },
  smb: { label: 'SMB/NFS', filter: 'smb', port: 445 },
  vnc: { label: 'VNC', filter: 'other', port: 5900 },
  other: { label: 'Other', filter: 'other', port: 0 },
};
const FILTERS = [['all', 'All'], ['web', 'HTTP/S'], ['ssh', 'SSH'], ['rdp', 'RDP'], ['smb', 'SMB/NFS'], ['other', 'Other']];

let hosts = [];
let status = {};
let unifiOn = false;
let unifiState = 'off';
let kindFilter = 'all';
let timer = null;
let view = 'list';
let subnet = '';
let dhcp = '';
let seenList = []; // everything UniFi sees (Space view)

// Sort addresses numerically (192.168.1.9 before 192.168.1.10), host names after.
const ipKey = (ip) => (/^\d+(\.\d+){3}$/.test(ip) ? ip.split('.').map((n) => n.padStart(3, '0')).join('.') : `~${ip}`);
const hostPort = (h) => (h.port && h.port !== KINDS[h.kind]?.port ? `:${h.port}` : '');
const fullPath = (h) => (h.path ? (h.path.startsWith('/') ? h.path : `/${h.path}`) : '');

// What the main button does for each type.
function action(h) {
  const u = h.user ? `${h.user}@` : '';
  switch (h.kind) {
    case 'http': case 'https':
      return { label: 'Open', href: `${h.kind}://${h.ip}${hostPort(h)}${fullPath(h)}` };
    case 'ssh':
      return { label: 'Copy SSH', copy: `ssh ${u}${h.ip}${h.port && h.port !== 22 ? ` -p ${h.port}` : ''}` };
    case 'rdp':
      return { label: 'RDP file', rdp: true, copy: `${h.ip}${hostPort(h)}` };
    case 'smb':
      return { label: 'Copy path', copy: `\\\\${h.ip}${h.path ? `\\${h.path.replace(/^[/\\]+/, '').replace(/\//g, '\\')}` : ''}` };
    case 'vnc':
      return { label: 'Copy VNC', copy: `${h.ip}:${h.port || 5900}` };
    default:
      return { label: 'Copy', copy: `${h.ip}${h.port ? `:${h.port}` : ''}` };
  }
}

function badge(h) {
  const k = KINDS[h.kind] || KINDS.other;
  const extra = h.kind === 'ssh' ? h.user || h.port : h.port || '';
  return `<span class="ipm-badge k-${esc(h.kind)}">${esc(k.label)}${extra ? ` · ${esc(extra)}` : ''}</span>`;
}

function dot(h) {
  const s = status[h.id];
  if (!s) return '<span class="ipm-dot" title="Checking…"></span>';
  const p = s.port, u = s.unifi;
  const lines = [];
  if (p) lines.push(p.up ? `Port ${h.port} answers (${p.ms} ms)` : `Port ${h.port} does not answer`);
  if (u) lines.push(`UniFi: ${u.online ? 'online' : 'offline'}${u.name ? ` as "${u.name}"` : ''}${u.type ? ` (${u.type.toLowerCase()})` : ''}${u.ip && u.ip !== h.ip ? `, now at ${u.ip}` : ''}`);
  else if (unifiState === 'ok') lines.push('UniFi: not connected right now');
  const up = p ? p.up : u ? u.online : null;
  const warn = p && !p.up && u?.online; // device is on, service is not
  const cls = up === null ? '' : warn ? 'warn' : up ? 'up' : 'down';
  return `<span class="ipm-dot ${cls}" title="${esc(lines.join('\n') || 'No port to check')}"></span>`;
}

function rowHtml(h) {
  const a = action(h);
  const btn = a.href
    ? `<a class="ipm-act web" href="${esc(a.href)}" target="_blank" rel="noopener">${esc(a.label)} ↗</a>`
    : `<button type="button" class="ipm-act k-${esc(h.kind)}" data-act="${esc(h.id)}">${esc(a.label)}</button>`;
  return `
    <div class="ipm-row" data-id="${esc(h.id)}">
      <button type="button" class="ipm-ip" data-copy="${esc(h.ip)}" title="Copy IP">${dot(h)}<span>${esc(h.ip)}</span><svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button>
      <div class="ipm-info">
        <div class="ipm-name">${esc(h.name)} ${badge(h)}</div>
        ${h.note ? `<div class="ipm-note">${esc(h.note)}</div>` : ''}
      </div>
      <div class="ipm-actions">${btn}<button type="button" class="ipm-edit" data-edit="${esc(h.id)}" title="Edit" aria-label="Edit ${esc(h.name)}">✎</button></div>
    </div>`;
}

function render() {
  $('#ipmCount').textContent = `${hosts.length} ${hosts.length === 1 ? 'entry' : 'entries'}`;
  const u = $('#ipmUnifi');
  u.textContent = unifiState === 'ok' ? '· UniFi connected' : unifiOn && unifiState !== 'off' ? '· UniFi unreachable' : '';
  u.title = unifiOn && unifiState !== 'ok' ? unifiState : '';
  u.className = unifiState === 'ok' ? 'ok' : 'bad';
  const space = view === 'space';
  $('#ipmList').hidden = space; $('#ipmFilter').hidden = space; $('#ipmKinds').hidden = space;
  $('#ipmSpace').hidden = !space; $('#ipmSpaceTools').hidden = !space;
  document.querySelectorAll('.ipm-view button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
  if (space) renderSpace(); else renderList();
}

function renderList() {
  const q = $('#ipmFilter').value.trim().toLowerCase();
  const list = hosts
    .filter((h) => kindFilter === 'all' || (KINDS[h.kind] || KINDS.other).filter === kindFilter)
    .filter((h) => !q || [h.ip, h.name, h.group, h.note, h.user, h.path, String(h.port), KINDS[h.kind]?.label, status[h.id]?.unifi?.name]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  const groups = new Map();
  for (const h of list.sort((a, b) => ipKey(a.ip).localeCompare(ipKey(b.ip)) || a.port - b.port)) {
    if (!groups.has(h.group)) groups.set(h.group, []);
    groups.get(h.group).push(h);
  }
  // Groups in the order they were first created.
  const order = [...new Set(hosts.map((h) => h.group))];
  const sorted = [...groups].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  $('#ipmKinds').innerHTML = FILTERS.map(([k, l]) => `<button type="button" class="ipm-chip${k === kindFilter ? ' on' : ''}" data-k="${k}">${l}</button>`).join('');
  $('#ipmList').innerHTML = sorted.length
    ? sorted.map(([g, items]) => `<h3>${esc(g)}</h3>${items.map(rowHtml).join('')}`).join('')
    : `<div class="ipm-empty">${hosts.length ? 'Nothing matches.' : 'No entries yet. Click <b>+ Add entry</b>' + (unifiOn ? ' or <b>From UniFi</b>' : '') + '.'}</div>`;
}

// ---------- Space view: every address of the subnet, free or in use ----------
const ipToInt = (ip) => (/^\d+(\.\d+){3}$/.test(ip) ? ip.split('.').reduce((a, n) => (n > 255 ? NaN : a * 256 + Number(n)), 0) : NaN);
const intToIp = (n) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join('.');

function guessSubnet() {
  const count = new Map();
  for (const ip of [...hosts.map((h) => h.ip), ...seenList.map((c) => c.ip)]) {
    if (!Number.isFinite(ipToInt(ip))) continue;
    const k = ip.split('.').slice(0, 3).join('.') + '.0/24';
    count.set(k, (count.get(k) || 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || '192.168.1.0/24';
}
// "192.168.1.0/24" -> { first, last, prefix }; /22 to /30 (up to 1024 addresses).
function parseSubnet(str) {
  const m = String(str).trim().match(/^(\d+\.\d+\.\d+\.\d+)(?:\/(\d+))?$/);
  const ip = m && ipToInt(m[1]);
  const prefix = m ? Number(m[2] ?? 24) : NaN;
  if (!Number.isFinite(ip) || !(prefix >= 22 && prefix <= 30)) return null;
  const size = 2 ** (32 - prefix);
  const first = Math.floor(ip / size) * size;
  return { first, last: first + size - 1, prefix };
}
// "192.168.1.100-192.168.1.254" or "100-254" (last part only) -> [from, to]
function parseRange(str, net) {
  const m = String(str).trim().match(/^([\d.]+)\s*-\s*([\d.]+)$/);
  if (!m || !net) return null;
  const full = (x) => (x.includes('.') ? ipToInt(x) : net.first - (net.first % 256) + Number(x));
  const a = full(m[1]), b = full(m[2]);
  return Number.isFinite(a) && Number.isFinite(b) ? [Math.min(a, b), Math.max(a, b)] : null;
}

function cellInfo(ip) {
  const entries = hosts.filter((h) => h.ip === ip);
  const seen = seenList.find((c) => c.ip === ip);
  return { entries, seen };
}

function renderSpace() {
  const net = parseSubnet(subnet || guessSubnet());
  const box = $('#ipmSpace');
  $('#ipmSubnet').placeholder = guessSubnet();
  if (!net) { box.innerHTML = '<div class="ipm-empty">Enter a subnet between /22 and /30, e.g. 192.168.1.0/24.</div>'; return; }
  const pool = parseRange(dhcp, net);
  const inPool = (n) => pool && n >= pool[0] && n <= pool[1];
  const showTwo = net.prefix < 24;
  let free = 0, freeStatic = 0, used = 0, unknown = 0, nextFree = null;
  const cells = [];
  for (let n = net.first; n <= net.last; n++) {
    const ip = intToIp(n);
    const label = showTwo ? ip.split('.').slice(2).join('.') : `.${ip.split('.')[3]}`;
    if (n === net.first || n === net.last) {
      cells.push(`<div class="sp reserved" title="${esc(ip)}: ${n === net.first ? 'network address' : 'broadcast'}"><b>${esc(label)}</b></div>`);
      continue;
    }
    const { entries, seen } = cellInfo(ip);
    const dh = inPool(n) ? ' dhcp' : '';
    if (entries.length) {
      used++;
      const st = status[entries[0].id];
      const off = !!(st && (st.port ? !st.port.up : st.unifi && !st.unifi.online) && !st.unifi?.online);
      const tip = `${ip}\n${entries.map((h) => `${h.name} (${KINDS[h.kind]?.label || h.kind}${h.port ? ` ${h.port}` : ''})`).join('\n')}${seen ? `\nUniFi: ${seen.name || 'online'}` : ''}${off ? '\nNot answering right now' : ''}`;
      cells.push(`<button type="button" class="sp map${off ? ' off' : ''}${dh}" data-ip="${esc(ip)}" title="${esc(tip)}"><b>${esc(label)}</b><i>${esc(entries[0].name)}</i></button>`);
    } else if (seen) {
      unknown++;
      cells.push(`<button type="button" class="sp seen${dh}" data-ip="${esc(ip)}" title="${esc(`${ip}\nSeen by UniFi: ${seen.name || '(no name)'}${seen.type ? ` (${seen.type.toLowerCase()})` : ''}\nNot in your map yet: click to add`)}"><b>${esc(label)}</b><i>${esc(seen.name)}</i></button>`);
    } else {
      free++;
      if (!dh) { freeStatic++; if (!nextFree) nextFree = ip; }
      cells.push(`<button type="button" class="sp free${dh}" data-ip="${esc(ip)}" title="${esc(`${ip}: free${dh ? ' (inside the DHCP pool, the gateway may hand it out)' : ''}\nClick to add an entry`)}"><b>${esc(label)}</b></button>`);
    }
  }
  box.innerHTML = `
    <div class="sp-sum">
      <span><b>${free}</b> free${pool ? ` (${freeStatic} outside DHCP)` : ''}</span>
      <span><b>${used}</b> in your map</span>
      ${unifiOn ? `<span><b>${unknown}</b> seen by UniFi only</span>` : ''}
      ${nextFree ? `<span class="grow"></span><button type="button" class="ipm-btn small" data-ip="${esc(nextFree)}">Use next free: ${esc(nextFree)}</button>` : ''}
    </div>
    <div class="sp-legend">
      <span><i class="sp free"></i>Free</span><span><i class="sp free dhcp"></i>Free, DHCP pool</span>
      <span><i class="sp map"></i>In your map</span><span><i class="sp map off"></i>In map, not answering</span>
      ${unifiOn ? '<span><i class="sp seen"></i>Seen by UniFi, not in map</span>' : ''}<span><i class="sp reserved"></i>Reserved</span>
    </div>
    <div class="sp-grid">${cells.join('')}</div>
    ${unifiOn ? '' : '<div class="hint">Connect UniFi (UNIFI_URL + UNIFI_API_KEY) to also see devices that are not in your map. Without it, a device that is not in your map shows as free.</div>'}`;
}

async function loadSeen() {
  if (!unifiOn) { seenList = []; return; }
  try { seenList = (await api('GET', '/api/unifi/clients')).clients; } catch { /* keep the last list */ }
}

let spaceSave;
function saveSpaceSettings() {
  subnet = $('#ipmSubnet').value.trim();
  dhcp = $('#ipmDhcp').value.trim();
  render();
  clearTimeout(spaceSave);
  spaceSave = setTimeout(() => api('PUT', '/api/settings', { ipSubnet: subnet, ipDhcp: dhcp }).catch((e) => toast(e.message)), 600);
}
$('#ipmSubnet').addEventListener('input', saveSpaceSettings);
$('#ipmDhcp').addEventListener('input', saveSpaceSettings);

async function setView(v) {
  view = v;
  try { localStorage.setItem('sd.ipview', v); } catch { /* ignore */ }
  render();
  if (v === 'space') { await loadSeen(); render(); }
}
document.querySelector('.ipm-view').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
$('#ipmSpace').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ip]'); if (!b) return;
  const ip = b.dataset.ip;
  const { entries, seen } = cellInfo(ip);
  if (entries.length === 1) openHost(entries[0]);
  else if (entries.length > 1) { $('#ipmFilter').value = ip; kindFilter = 'all'; setView('list'); }
  else openHost(null, seen ? { ip, name: seen.name, mac: seen.mac } : { ip });
});

async function refreshStatus() {
  try {
    const r = await api('GET', '/api/hosts/status');
    status = r.status; unifiState = r.unifi;
    if (view === 'space') await loadSeen();
  } catch { /* keep the last status */ }
  if (!$('#ipMap').hidden) render();
}

async function load() {
  const r = await api('GET', '/api/hosts');
  hosts = r.hosts; unifiOn = r.unifi;
  subnet = r.subnet || ''; dhcp = r.dhcp || '';
  $('#ipmSubnet').value = subnet; $('#ipmDhcp').value = dhcp;
  $('#ipmImport').hidden = !unifiOn;
}

export async function openMap() {
  $('#ipMap').hidden = false;
  try { await load(); } catch (e) { toast(e.message); }
  try { view = localStorage.getItem('sd.ipview') === 'space' ? 'space' : 'list'; } catch { /* ignore */ }
  render();
  if (view === 'list') $('#ipmFilter').focus(); else loadSeen().then(render);
  refreshStatus();
  clearInterval(timer); timer = setInterval(refreshStatus, 30000);
}
function closeMap() {
  $('#ipMap').hidden = true;
  clearInterval(timer);
}

async function copy(text, what = text) {
  try { await navigator.clipboard.writeText(text); }
  catch { // http:// pages on the LAN have no clipboard API
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast(`Copied ${what}`);
}

// A .rdp file opens straight in Remote Desktop (Windows, Microsoft "Windows App" on Mac).
function downloadRdp(h) {
  const lines = [`full address:s:${h.ip}${hostPort(h)}`, 'prompt for credentials:i:1', 'screen mode id:i:2'];
  if (h.user) lines.push(`username:s:${h.user}`);
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'application/x-rdp' })),
    download: `${(h.name || h.ip).replace(/[^\w.-]+/g, '_')}.rdp`,
  });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- add / edit ----------
const dlg = $('#hostDlg');
const form = $('#hostForm');
let editing = null;

function syncFields() {
  const k = form.kind.value;
  $('#hostUserRow').hidden = !['ssh', 'rdp'].includes(k);
  $('#hostPathRow').hidden = !['http', 'https', 'smb'].includes(k);
  form.port.placeholder = KINDS[k].port ? String(KINDS[k].port) : 'none';
}
form.kind.addEventListener('change', () => { form.port.value = ''; syncFields(); });

function openHost(h = null, prefill = {}) {
  editing = h;
  const v = h || { kind: 'https', ...prefill, group: prefill.group || hosts.at(-1)?.group || '' };
  $('#hostTitle').textContent = h ? 'Edit entry' : 'Add entry';
  for (const k of ['ip', 'name', 'group', 'user', 'path', 'note', 'mac']) form[k].value = v[k] || '';
  form.kind.value = v.kind || 'https';
  form.port.value = h && h.port !== KINDS[h.kind].port ? h.port || '' : '';
  $('#hostDelete').hidden = !h;
  $('#hostGroups').innerHTML = [...new Set(hosts.map((x) => x.group))].map((g) => `<option value="${esc(g)}">`).join('');
  syncFields();
  dlg.showModal();
  (h ? form.name : form.ip).focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(['ip', 'kind', 'port', 'name', 'group', 'user', 'path', 'note', 'mac'].map((k) => [k, form[k].value.trim()]));
  try {
    if (editing) Object.assign(editing, await api('PUT', `/api/hosts/${editing.id}`, body));
    else hosts.push(await api('POST', '/api/hosts', body));
    dlg.close(); render(); refreshStatus();
  } catch (err) { toast(err.message); }
});
$('#hostCancel').onclick = () => dlg.close();
$('#hostDelete').onclick = async () => {
  if (!editing || !confirm(`Delete "${editing.name}"?`)) return;
  try { await api('DELETE', `/api/hosts/${editing.id}`); hosts = hosts.filter((x) => x !== editing); dlg.close(); render(); } catch (err) { toast(err.message); }
};

// ---------- import from UniFi ----------
let unifiClients = [];
function renderUnifi() {
  const q = $('#unifiFilter').value.trim().toLowerCase();
  const known = new Set(hosts.flatMap((h) => [h.ip, h.mac].filter(Boolean)));
  const list = unifiClients
    .filter((c) => !known.has(c.ip) && !(c.mac && known.has(c.mac)))
    .filter((c) => !q || [c.name, c.ip, c.mac, c.type].some((v) => String(v || '').toLowerCase().includes(q)))
    .sort((a, b) => ipKey(a.ip).localeCompare(ipKey(b.ip)));
  $('#unifiList').innerHTML = list.length ? list.map((c) => `
    <button type="button" class="ipm-pick" data-i="${unifiClients.indexOf(c)}">
      <span class="ipm-dot ${c.online ? 'up' : 'down'}"></span>
      <code>${esc(c.ip)}</code><span class="grow">${esc(c.name || '(no name)')}</span><span class="hint">${esc(c.type.toLowerCase())}</span>
    </button>`).join('') : '<div class="hint">Everything UniFi sees is already in your map.</div>';
}
$('#ipmImport').onclick = async () => {
  try { unifiClients = (await api('GET', '/api/unifi/clients')).clients; } catch (err) { toast(err.message); return; }
  $('#unifiFilter').value = '';
  renderUnifi();
  $('#unifiDlg').showModal();
};
$('#unifiFilter').addEventListener('input', renderUnifi);
$('#unifiList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-i]'); if (!b) return;
  const c = unifiClients[b.dataset.i];
  $('#unifiDlg').close();
  openHost(null, { ip: c.ip, name: c.name, mac: c.mac, group: c.source === 'device' ? 'Network & Infra' : '' });
});

// ---------- events ----------
$('#ipMapBtn').onclick = openMap;
$('#ipHint').onclick = openMap;
$('#ipmClose').onclick = closeMap;
$('#ipmAdd').onclick = () => openHost();
$('#ipmFilter').addEventListener('input', render);
$('#ipMap').addEventListener('click', (e) => {
  if (!e.target.closest('.ipm-panel')) return closeMap();
  const chip = e.target.closest('.ipm-chip');
  if (chip) { kindFilter = chip.dataset.k; render(); return; }
  const ip = e.target.closest('[data-copy]');
  if (ip) { copy(ip.dataset.copy); return; }
  const ed = e.target.closest('[data-edit]');
  if (ed) { openHost(hosts.find((h) => h.id === ed.dataset.edit)); return; }
  const act = e.target.closest('[data-act]');
  if (act) {
    const h = hosts.find((x) => x.id === act.dataset.act);
    const a = action(h);
    if (a.rdp) downloadRdp(h); else copy(a.copy);
  }
});
$('#ipMap').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.ipm-row'); if (!row) return;
  e.preventDefault(); openHost(hosts.find((h) => h.id === row.dataset.id));
});
document.addEventListener('keydown', (e) => {
  const open = !$('#ipMap').hidden;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (open) $('#ipmFilter').focus(); else if (!document.querySelector('dialog[open]')) openMap();
    return;
  }
  if (open && e.key === 'Escape' && !document.querySelector('dialog[open]')) {
    if ($('#ipmFilter').value) { $('#ipmFilter').value = ''; render(); } else closeMap();
    e.stopPropagation();
    return;
  }
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName) || document.querySelector('dialog[open]');
  if (!open && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'i') { e.preventDefault(); openMap(); }
});
// Show the Ctrl/⌘ key the person actually has.
if (/Mac|iPhone|iPad/.test(navigator.platform)) $('#ipHint kbd').textContent = '⌘K';

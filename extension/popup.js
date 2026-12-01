const $ = (id) => document.getElementById(id);
const port = chrome.runtime.connect({ name: 'popup' });
let room = null;

chrome.storage.local.get(['name', 'invite']).then((s) => {
  $('name').value = s.name || '';
  $('invite').value = s.invite || '';
});

$('joinBtn').onclick = () => {
  $('error').classList.add('hidden');
  port.postMessage({ type: 'join', invite: $('invite').value, name: $('name').value });
};
$('invite').onkeydown = (e) => { if (e.key === 'Enter') $('joinBtn').click(); };
$('leaveBtn').onclick = () => port.postMessage({ type: 'leave' });
$('openBtn').onclick = () => {
  chrome.tabs.create({ url: room.media.url });
  window.close();
};
// The player tab: the room's video (when shared by the host), chat, people and voice.
$('playerBtn').onclick = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('player.html') });
  window.close();
};

port.onMessage.addListener((m) => {
  if (m.type !== 'state') return;
  room = m.state;
  render();
});

function render() {
  const joined = room.joined;
  const connected = room.status === 'connected';
  $('joinView').classList.toggle('hidden', joined);
  $('roomView').classList.toggle('hidden', !joined);
  $('dot').className = `dot ${connected ? 'ok' : joined ? 'warn' : ''}`;
  $('status').textContent = connected ? `In a room · ${room.members.length} people`
    : joined ? 'Connecting…' : 'Watch together with friends';
  $('error').textContent = room.error || '';
  $('error').classList.toggle('hidden', !room.error);
  if (!joined) return;

  const media = room.media;
  $('nowTitle').textContent = media ? media.title : 'Nothing yet';
  const tabKind = media?.kind === 'netflix' ? 'Netflix' : media?.kind === 'youtube' ? 'YouTube' : null;
  $('nowHint').textContent = !media ? 'Pick something in the app, or open a title on Netflix or YouTube and press "Watch this together".'
    : tabKind ? `Plays in a ${tabKind} tab. Open it below; chat and voice are in the player.`
    : media.shared ? 'Plays in the Couchline player.' : 'This link only plays in the Couchline app (the host hasn\'t shared it).';
  $('openBtn').classList.toggle('hidden', !tabKind);
  $('openBtn').textContent = `Open on ${tabKind || 'Netflix'}`;

  const ul = $('people');
  ul.textContent = '';
  for (const p of room.members) {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = p.name + (p.id === room.myId ? ' (you)' : '');
    li.append(n);
    const tag = document.createElement('span');
    tag.className = `tag${p.ready ? ' ok' : ''}`;
    tag.textContent = (p.client === 'extension' ? 'Browser' : 'App') + (p.watching ? (p.ready ? ' · ready' : ' · loading') : '');
    li.append(tag);
    ul.append(li);
  }
}

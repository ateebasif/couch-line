// The menu bar. Room actions are sent to the window, which already has the code
// (and the permission checks) for them.
import { app, Menu, shell } from 'electron';
import { REPO } from './updates.js';

const isMac = process.platform === 'darwin';

export function setupMenu({ send, checkForUpdates }) {
  const cmd = (id, label, accelerator) => ({ id, label, accelerator, click: () => send(id) });
  const link = (label, url) => ({ label, click: () => shell.openExternal(url) });
  const about = { label: 'About Couchline', click: () => app.showAboutPanel() };
  const updates = { id: 'updates', label: 'Check for Updates…', click: checkForUpdates };
  const settings = cmd('settings', 'Settings…', 'CmdOrCtrl+,');
  const sep = { type: 'separator' };

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{
      label: 'Couchline',
      submenu: [about, updates, sep, settings, sep, { role: 'services' }, sep,
        { role: 'hide', label: 'Hide Couchline' }, { role: 'hideOthers' }, { role: 'unhide' }, sep, { role: 'quit', label: 'Quit Couchline' }],
    }] : []),
    {
      label: 'File',
      submenu: [
        cmd('host', 'Host a Room', 'CmdOrCtrl+Shift+N'),
        cmd('join', 'Join with Copied Link', 'CmdOrCtrl+J'),
        sep,
        cmd('new-video', 'New Video…', 'CmdOrCtrl+N'),
        cmd('copy-invite', 'Copy Invite Link', 'CmdOrCtrl+Shift+C'),
        sep,
        cmd('leave', 'Leave Room…'),
        ...(isMac ? [{ role: 'close' }] : [sep, settings, sep, { role: 'quit' }]),
      ],
    },
    { role: 'editMenu' },
    {
      // Space, R, M and C also work on their own while watching.
      label: 'Playback',
      submenu: [cmd('play', 'Play or Pause for Everyone'), cmd('resync', 'Resync My Video'), cmd('mute', 'Mute or Unmute Video')],
    },
    {
      label: 'View',
      submenu: [
        cmd('sidebar', 'Show or Hide Sidebar', 'CmdOrCtrl+B'),
        sep, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, sep, { role: 'togglefullscreen' },
        // Reloading drops you out of the room, so it's only there while developing.
        ...(app.isPackaged ? [] : [sep, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        link('Couchline Help', `${REPO}/blob/main/INSTALL.md`),
        cmd('shortcuts', 'Keyboard Shortcuts', 'CmdOrCtrl+/'),
        link('Get the Chrome Extension', `${REPO}/blob/main/INSTALL.md#b-just-the-chrome-extension`),
        sep,
        link('What\'s New', `${REPO}/releases`),
        link('Report a Problem', `${REPO}/issues/new`),
        ...(isMac ? [] : [sep, updates, about]),
      ],
    },
  ]));
  updateMenu({ inRoom: false, isHost: false });
}

export function updateMenu({ inRoom, isHost }) {
  const menu = Menu.getApplicationMenu();
  const enable = (ids, on) => { for (const id of ids) { const item = menu?.getMenuItemById(id); if (item) item.enabled = on; } };
  enable(['host', 'join'], !inRoom);
  enable(['new-video', 'leave', 'play', 'resync', 'mute', 'sidebar'], inRoom);
  enable(['copy-invite'], inRoom && isHost);
}

import { join } from 'node:path';
import { app, BrowserWindow, nativeTheme, safeStorage, shell } from 'electron';
import type { ShellKind, ShellPreference } from '@shared/types';
import { createAgentService } from './agent/service';
import { registerIpc } from './ipc';
import { createProviderRegistry } from './providers/registry';
import { FileSecretStore } from './store/secretStore';
import { FileSessionStore } from './store/sessionStore';
import { FileSettingsStore } from './store/settingsStore';
import { matchesCommandRule } from './tools/commandRules';
import { createToolRegistry } from './tools/index';
import { detectShells } from './tools/shell';

// Tests and E2E runs point the app at a throwaway profile directory.
const userDataOverride = process.env['AIA_USER_DATA_DIR'];
if (userDataOverride) {
  app.setPath('userData', userDataOverride);
}

const rendererDevUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined;

function openExternalSafe(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      void shell.openExternal(parsed.toString());
    }
  } catch {
    // not a valid URL - ignore
  }
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 580,
    show: false,
    title: 'AIA II',
    autoHideMenuBar: true,
    // The exe itself must stay byte-identical to stock Electron (Smart App Control),
    // so the app icon is applied to the window/taskbar at runtime instead.
    icon: app.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(__dirname, '../../resources/icon.ico'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17171b' : '#fbfbfc',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // The renderer is a local UI only: never let it open windows or navigate away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault();
      openExternalSafe(url);
    }
  });

  if (rendererDevUrl) {
    void win.loadURL(rendererDevUrl);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
  return win;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let disposeAgent: (() => Promise<void>) | null = null;
  let quitting = false;

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    const userData = app.getPath('userData');
    const settings = new FileSettingsStore(userData, { locale: app.getSystemLocale() || app.getLocale() });
    const secrets = new FileSecretStore(userData, {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (data) => safeStorage.decryptString(data),
    });
    const sessions = new FileSessionStore(userData);
    const providers = createProviderRegistry({ settings, secrets });
    const tools = createToolRegistry();

    let shells: ShellKind[] | null = null;
    const getShells = (): ShellKind[] => (shells ??= detectShells());
    const resolveShell = (pref: ShellPreference): ShellKind => (pref === 'auto' ? (getShells()[0] ?? 'powershell') : pref);

    const agent = createAgentService({ settings, sessions, providers, tools, matchCommandRule: matchesCommandRule, resolveShell });
    disposeAgent = () => agent.dispose();

    registerIpc({ settings, secrets, providers, agent, getMainWindow: () => mainWindow, detectShells: getShells });

    mainWindow = createMainWindow();
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  });

  // Let running agents stop and pending session writes finish before exiting.
  app.on('before-quit', (event) => {
    if (quitting || !disposeAgent) return;
    quitting = true;
    event.preventDefault();
    void disposeAgent().finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

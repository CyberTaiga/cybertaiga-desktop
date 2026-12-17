import { BrowserWindow, app, session, type Session } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Renderer hardening (desktop spec §5): sandboxed, context-isolated renderer with no
 * Node, packaged local content only, strict CSP, in-memory session, all remote
 * navigation, window creation, webviews and permission requests blocked.
 */

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function rendererIndex(appRoot: string): string {
  return path.join(appRoot, 'dist', 'renderer', 'index.html');
}

export function isAllowedRendererUrl(url: string, rendererDirUrl: string): boolean {
  if (url.startsWith('devtools://')) return !app.isPackaged;
  return url.startsWith(rendererDirUrl) && !url.slice(rendererDirUrl.length).includes('..');
}

function hardenSession(ses: Session, rendererDirUrl: string): void {
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));
  ses.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !isAllowedRendererUrl(details.url, rendererDirUrl) });
  });
  ses.webRequest.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } });
  });
  ses.on('will-download', (e) => e.preventDefault());
}

export function installGlobalGuards(): void {
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (e) => e.preventDefault());
    contents.on('will-redirect', (e) => e.preventDefault());
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

export function createMainWindow(appRoot: string, preloadPath: string): BrowserWindow {
  const indexFile = rendererIndex(appRoot);
  const rendererDirUrl = pathToFileURL(path.dirname(indexFile) + path.sep).toString();
  // In-memory partition: no persistent cookies, cache or storage on disk.
  const ses = session.fromPartition('cybertaiga-ui', { cache: false });
  hardenSession(ses, rendererDirUrl);

  const win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'CyberTaiga',
    backgroundColor: '#f6f7f5',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      devTools: !app.isPackaged,
      session: ses,
    },
  });
  win.once('ready-to-show', () => win.show());
  void win.loadFile(indexFile);
  return win;
}

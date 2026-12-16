const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const updater = require('./updater');

async function installTarget(app, runtime) {
  if (!app.isPackaged) return null;
  if (runtime.platform === 'win32' && runtime.env.LOCALAPPDATA && !runtime.env.PORTABLE_EXECUTABLE_FILE) {
    const folder = path.resolve(runtime.env.LOCALAPPDATA) + path.sep;
    if (app.getPath('exe').toLowerCase().startsWith(folder.toLowerCase())) return { platform: 'win32' };
  }
  if (runtime.platform === 'linux' && path.isAbsolute(runtime.env.APPIMAGE || '')) {
    try {
      const executable = await fs.realpath(runtime.env.APPIMAGE);
      await fs.access(path.dirname(executable), fs.constants.W_OK);
      if ((await fs.stat(executable)).isFile()) return { platform: 'linux', executable };
    } catch {
      return null;
    }
  }
  return null;
}

async function downloadVerifiedAsset(asset, destination, fetchImpl) {
  const prefix = updater.RELEASES_PAGE + '/download/';
  if (!asset?.url.startsWith(prefix) || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
    throw new Error('A verified installer is unavailable for this release');
  }
  const response = await fetchImpl(asset.url);
  if (!response.ok || !response.body) throw new Error('Update download failed');
  if (response.url && !updater.isAllowedDownloadUrl(response.url)) throw new Error('Unexpected update download host');
  const hash = createHash('sha256');
  const stream = Readable.fromWeb(response.body);
  stream.on('data', chunk => hash.update(chunk));
  await pipeline(stream, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  if ('sha256:' + hash.digest('hex') !== asset.digest.toLowerCase()) throw new Error('Update checksum did not match');
}

function startInstaller(file, spawnInstaller) {
  return new Promise((resolve, reject) => {
    const child = spawnInstaller(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function registerAutomaticUpdates(ipcMain, app, {
  runtime = process, fetchImpl = fetch, spawnInstaller = spawn, defer = setTimeout,
} = {}) {
  let installing = false;
  let prepared;
  const clean = staging => fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  ipcMain.handle('update-auto-supported', async () => Boolean(await installTarget(app, runtime)));
  ipcMain.handle('update-auto-prepare', async (_event, expectedVersion) => {
    if (installing || prepared) return { error: 'An automatic update is already running' };
    installing = true;
    let staging;
    try {
      const target = await installTarget(app, runtime);
      if (!target) throw new Error('Automatic installation is unavailable for this installation');
      const info = await updater.checkForUpdate({
        currentVersion: app.getVersion(), platform: target.platform, arch: runtime.arch, fetchImpl,
      });
      if (!info.available || info.latestVersion !== expectedVersion) throw new Error('The release has changed. Check again for updates.');
      const parent = target.executable ? path.dirname(target.executable) : os.tmpdir();
      staging = await fs.mkdtemp(path.join(parent, '.friendly-chat-update-'));
      const file = path.join(staging, target.executable ? 'update.AppImage' : 'setup.exe');
      await downloadVerifiedAsset(info.asset, file, fetchImpl);
      prepared = { target, file, staging, version: expectedVersion };
      installing = false;
      return { ready: true };
    } catch (error) {
      if (staging) await clean(staging);
      installing = false;
      return { error: error.message };
    }
  });

  ipcMain.handle('update-auto-install', async (_event, version, apply) => {
    if (!prepared || prepared.version !== version) return { error: 'No matching update is ready' };
    const { target, file, staging } = prepared;
    prepared = undefined;
    if (!apply) {
      await clean(staging);
      return { cancelled: true };
    }
    installing = true;
    try {
      if (target.executable) {
        await fs.chmod(file, 0o755);
        await fs.rename(file, target.executable);
        app.relaunch({ execPath: target.executable, args: runtime.argv.slice(1) });
        await clean(staging);
      } else {
        await startInstaller(file, spawnInstaller);
      }
      defer(() => app.quit(), 500);
      return { installing: true };
    } catch (error) {
      await clean(staging);
      installing = false;
      return { error: error.message };
    }
  });
}

module.exports = { registerAutomaticUpdates };

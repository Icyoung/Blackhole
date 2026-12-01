import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const [role, ...options] = process.argv.slice(2);
if (!['voyager', 'horizon'].includes(role)) throw new Error('Select horizon or voyager');
if (options.some(option => !['--installer', '--universal'].includes(option))) {
  throw new Error('Supported build options are --installer and --universal');
}

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const name = role === 'horizon' ? 'Horizon' : 'Voyager';
const identifier = process.platform === 'linux'
  ? (role === 'horizon' ? 'com.example.horizon' : 'dev.icyou.voyager')
  : 'dev.icyou.blackhole.' + role;
const universal = options.includes('--universal');
if (universal && !mac) throw new Error('--universal requires macOS');
const hostTarget = execFileSync('rustc', ['-vV'], {encoding: 'utf8'}).match(/^host: (.+)$/m)[1];
const target = universal ? 'universal-apple-darwin' : hostTarget;
const architectures = universal ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [target];
const suffix = windows ? '.exe' : '';
const binaryDir = resolve('src-tauri/binaries');
const deploymentEnv = mac ? {...process.env, MACOSX_DEPLOYMENT_TARGET: '13.0'} : process.env;
const bundle = {
  externalBin: [],
  icon: [role === 'voyager'
    ? resolve('src-tauri/icons/voyager.png')
    : resolve('src-tauri/icons/horizon-macos/AppIcon.appiconset/app_icon_256.png')],
};
if (mac) bundle.macOS = {entitlements: resolve(role === 'horizon'
  ? '../horizon/native/macos/Horizon.entitlements'
  : '../voyager/native/macos/Voyager.entitlements')};
if (windows) bundle.icon.push(resolve('src-tauri/icons/' + role + '.ico'));

function cargoBuild(path, output, architecture, extra) {
  execFileSync('cargo', [
    'build', '--locked', '--release', '--manifest-path', resolve(path, 'Cargo.toml'),
    '--target-dir', output, '--target', architecture, ...extra,
  ], {env: deploymentEnv, stdio: 'inherit'});
  return resolve(output, architecture, 'release');
}

function sidecarPath(binary, architecture = target) {
  return resolve(binaryDir, binary + '-' + architecture + suffix);
}

function combineSidecars(binary) {
  if (universal) {
    execFileSync('lipo', ['-create', ...architectures.map(arch => sidecarPath(binary, arch)),
      '-output', sidecarPath(binary)], {stdio: 'inherit'});
  }
  if (!statSync(sidecarPath(binary)).isFile()) throw new Error('Missing native binary ' + binary);
}

const daemon = '../horizon/daemon';
const daemonOutput = resolve(daemon, 'target');
const tunnel = '../../packages/tunnel';
mkdirSync(binaryDir, {recursive: true});
if (role === 'horizon') {
  const binaries = mac ? ['horizon-daemon', 'horizon-vpn-helper'] : ['horizon-daemon'];
  for (const architecture of architectures) {
    const output = cargoBuild(daemon, daemonOutput, architecture, binaries.flatMap(binary => ['--bin', binary]));
    for (const binary of binaries) {
      copyFileSync(resolve(output, binary + suffix), sidecarPath(binary, architecture));
    }
  }
  combineSidecars('horizon-daemon');
  bundle.externalBin.push('binaries/horizon-daemon');
  if (mac) {
    combineSidecars('horizon-vpn-helper');
    const helper = sidecarPath('horizon-vpn-helper');
    if (process.env.APPLE_SIGNING_IDENTITY) {
      execFileSync('codesign', [
        '--force', '--options', 'runtime', '--timestamp',
        '--sign', process.env.APPLE_SIGNING_IDENTITY, helper,
      ], {stdio: 'inherit'});
    }
    bundle.macOS.files = {
      'Resources/horizon-vpn-helper': helper,
      'Library/LaunchDaemons/dev.icyou.blackhole.horizon.vpn-helper.plist':
        resolve('../horizon/native/macos/LaunchDaemons/dev.icyou.blackhole.horizon.vpn-helper.plist'),
    };
  }
} else if (mac) {
  const native = '../voyager/native/macos';
  const helper = resolve(native, 'vpn-helper');
  for (const architecture of architectures) {
    const out = cargoBuild(helper, resolve(helper, 'target'), architecture, ['--bin', 'voyager-vpn-helper']);
    copyFileSync(resolve(out, 'voyager-vpn-helper'), sidecarPath('voyager-vpn-helper', architecture));
    const tunnelOutput = cargoBuild(tunnel, resolve(tunnel, 'target'), architecture, ['--lib']);
    const cache = resolve('src-tauri/target/swift-module-cache');
    const arch = architecture.startsWith('aarch64-') ? 'arm64' : 'x86_64';
    execFileSync('swiftc', [
      '-O', '-target', arch + '-apple-macosx13.0',
      '-module-cache-path', cache, '-import-objc-header', resolve(tunnel, 'include/tunnel.h'),
      resolve(native, 'VpnPlugin.swift'), resolve(native, 'voyager-vpn-bridge.swift'),
      resolve(tunnelOutput, 'libtunnel.a'), '-o', sidecarPath('voyager-vpn-bridge', architecture),
    ], {env: deploymentEnv, stdio: 'inherit'});
  }
  for (const binary of ['voyager-vpn-helper', 'voyager-vpn-bridge']) {
    combineSidecars(binary);
    bundle.externalBin.push('binaries/' + binary);
  }
}

const config = {
  productName: name,
  mainBinaryName: name,
  identifier,
  build: {
    frontendDist: '../dist-' + role,
    beforeBuildCommand: 'npm --prefix ../.. run build -- ' + (role === 'horizon' ? '--mode horizon ' : '') + '--outDir dist-' + role,
  },
  bundle,
  app: {windows: [{
    title: name, width: 800, height: 600, minWidth: 440, minHeight: 320,
    ...(mac && role === 'horizon' ? {
      titleBarStyle: 'Overlay', hiddenTitle: true,
    } : {}),
  }]},
};
if (role === 'horizon') {
  config.app.security = {capabilities: [{
    identifier: 'horizon-window',
    windows: ['main', 'horizon-settings'],
    permissions: [
      'core:event:allow-listen', 'core:event:allow-unlisten',
      'core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize',
    ],
  }]};
}
if (role === 'voyager') {
  config.app.security = {
    csp: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost ws: wss:; object-src 'none'; frame-src 'none'; base-uri 'none'",
  };
}
const bundles = mac ? ['--bundles', 'app'] : [];
const targetArgs = universal ? ['--target', target] : [];
execFileSync(process.execPath, [
  'tauri.mjs', 'build', '--config', JSON.stringify(config), ...bundles, ...targetArgs,
  '--', '--locked',
], {env: deploymentEnv, stdio: 'inherit'});

if (mac && options.includes('--installer')) {
  const targetDir = resolve('src-tauri', process.env.CARGO_TARGET_DIR || 'target');
  const app = resolve(targetDir, ...(universal ? [target] : []), 'release/bundle/macos', name + '.app');
  const installers = resolve(targetDir, 'release/installers');
  const {version} = JSON.parse(readFileSync('../../package.json'));
  const installer = resolve(installers, name + '_' + version + '_' + (universal ? 'universal' : target.split('-')[0]) + '.dmg');
  mkdirSync(installers, {recursive: true});
  const stage = mkdtempSync(resolve(tmpdir(), 'blackhole-dmg-'));
  const pending = mkdtempSync(resolve(installers, '.pending-'));
  const image = resolve(pending, name + '.dmg');
  try {
    execFileSync('/usr/bin/ditto', [app, resolve(stage, name + '.app')], {stdio: 'inherit'});
    symlinkSync('/Applications', resolve(stage, 'Applications'));
    for (let attempt = 1; ; attempt++) {
      try {
        const output = execFileSync('/usr/bin/hdiutil', [
          'create', '-ov', '-volname', name, '-srcfolder', stage, '-fs', 'HFS+',
          '-format', 'UDZO', image,
        ], {encoding: 'utf8'});
        process.stdout.write(output);
        break;
      } catch (error) {
        if (attempt === 5 || !error.stderr?.includes('Resource busy')) throw error;
        console.error('Disk image is busy, retrying Horizon or Voyager packaging');
        await delay(1500 * attempt);
      }
    }
    renameSync(image, installer);
    console.log('Installer saved to ' + installer);
  } finally {
    rmSync(stage, {recursive: true, force: true});
    rmSync(pending, {recursive: true, force: true});
  }
}

#!/usr/bin/env bun
/**
 * Build, validate, or install the Mail native macOS desktop app
 * (Pure Craft AppKit + STX screens + Local IMAP/SMTP/SQLite NativeAgent).
 *
 * Zero WebKit / WebView, zero 95 MB embedded Bun runtime.
 *
 * Usage:
 *   bun scripts/build-desktop.ts --check-only
 *   bun scripts/build-desktop.ts --distribution development
 *   bun scripts/build-desktop.ts --distribution development --install --launch
 *   DESKTOP_DISTRIBUTION=developer-id bun scripts/build-desktop.ts
 */
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import {
  agentHostArguments,
  assembleMacosApp,
  findDeveloperIdIdentity,
  findDevelopmentIdentity,
  loadMacosDesktop,
  looksLikeBunExecutable,
  macosOutputDirectory,
  macosScreens,
  validateMacosDesktop,
} from '@stacksjs/desktop-build'

const root = process.cwd()

const PRUNED_SERVER_PACKAGES: readonly RegExp[] = [
  /^@stacksjs\/config(?:\/.*)?$/,
  /^@stacksjs\/server(?:\/.*)?$/,
  /^@stacksjs\/router$/,
  /^@stacksjs\/stx(?:\/.*)?$/,
  /^@stacksjs\/database(?:\/.*)?$/,
  /^@stacksjs\/orm(?:\/.*)?$/,
  /^@stacksjs\/ts-cloud(?:\/.*)?$/,
  /^@stacksjs\/ts-faker(?:\/.*)?$/,
  /^@stacksjs\/payments(?:\/.*)?$/,
  /^@stacksjs\/mail(?:\/.*)?$/,
  /^@stacksjs\/notifications(?:\/.*)?$/,
  /^@stacksjs\/realtime(?:\/.*)?$/,
  /^@stacksjs\/search-engine(?:\/.*)?$/,
  /^@stacksjs\/bun-queue(?:\/.*)?$/,
]

const PRUNED_MODULE_SHIM = [
  'const noop = () => {};',
  'const proxy = new Proxy(function () { return {}; }, {',
  '  get(_t, prop) {',
  '    if (prop === "__esModule") return true;',
  '    if (prop === "default") return proxy;',
  '    if (prop === "then") return undefined;',
  '    return proxy;',
  '  },',
  '  apply() { return {}; },',
  '  construct() { return {}; },',
  '});',
  'module.exports = proxy;',
  'module.exports.default = proxy;',
  'module.exports.noop = noop;',
].join('\n')

const THIN_MACOS_LAUNCHER_C = String.raw`
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int is_exec(const char *p) {
  return p && p[0] != '\0' && access(p, X_OK) == 0;
}

static int find_bun(char *out, size_t out_len) {
  const char *env_bun = getenv("STACKS_BUN");
  if (!is_exec(env_bun)) env_bun = getenv("BUN_BIN");
  if (is_exec(env_bun)) {
    snprintf(out, out_len, "%s", env_bun);
    return 1;
  }
  const char *home = getenv("HOME");
  if (home && home[0] != '\0') {
    const char *home_candidates[] = {
      "/.local/share/pantry/global/packages/bun.com/v1/bin/bun",
      "/.local/share/pantry/global/bin/bun",
      "/.local/bin/bun",
      "/.bun/bin/bun",
      NULL
    };
    for (int i = 0; home_candidates[i]; i++) {
      snprintf(out, out_len, "%s%s", home, home_candidates[i]);
      if (is_exec(out)) return 1;
    }
  }
  const char *sys_candidates[] = { "/opt/homebrew/bin/bun", "/usr/local/bin/bun", NULL };
  for (int i = 0; sys_candidates[i]; i++) {
    if (is_exec(sys_candidates[i])) {
      snprintf(out, out_len, "%s", sys_candidates[i]);
      return 1;
    }
  }
  const char *path_env = getenv("PATH");
  if (path_env) {
    char copy[4096];
    snprintf(copy, sizeof(copy), "%s", path_env);
    char *save = NULL;
    for (char *dir = strtok_r(copy, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
      snprintf(out, out_len, "%s/bun", dir);
      if (is_exec(out)) return 1;
    }
  }
  return 0;
}

int main(int argc, char **argv) {
  char raw_exe[PATH_MAX];
  uint32_t raw_size = sizeof(raw_exe);
  if (_NSGetExecutablePath(raw_exe, &raw_size) != 0) return 1;
  char exe_path[PATH_MAX];
  if (!realpath(raw_exe, exe_path)) snprintf(exe_path, sizeof(exe_path), "%s", raw_exe);

  char macos_dir[PATH_MAX];
  snprintf(macos_dir, sizeof(macos_dir), "%s", exe_path);
  char *slash = strrchr(macos_dir, '/');
  if (!slash) return 1;
  *slash = '\0';

  char contents_dir[PATH_MAX];
  snprintf(contents_dir, sizeof(contents_dir), "%s", macos_dir);
  slash = strrchr(contents_dir, '/');
  if (!slash) return 1;
  *slash = '\0';

  char agent_js[PATH_MAX];
  char manifest_json[PATH_MAX];
  snprintf(agent_js, sizeof(agent_js), "%s/Resources/agent.js", contents_dir);
  snprintf(manifest_json, sizeof(manifest_json), "%s/Resources/desktop-agent.json", contents_dir);
  setenv("STACKS_DESKTOP_AGENT_MANIFEST", manifest_json, 0);

  char bun_path[PATH_MAX];
  if (!find_bun(bun_path, sizeof(bun_path))) {
    const char *osa[] = {
      "/usr/bin/osascript", "-e",
      "display alert \"Bun runtime required\" message \"Install Bun via Pantry or https://bun.sh to launch Mail.\" as critical",
      NULL
    };
    execv("/usr/bin/osascript", (char *const *)osa);
    return 127;
  }

  char **child_argv = (char **)calloc((size_t)argc + 3, sizeof(char *));
  if (!child_argv) return 1;
  child_argv[0] = bun_path;
  child_argv[1] = agent_js;
  for (int i = 1; i < argc; i++) child_argv[i + 1] = argv[i];
  child_argv[argc + 1] = NULL;
  execv(bun_path, child_argv);
  perror("execv(bun)");
  return 127;
}
`

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function resolveSlimZigJs(minimumSystemVersion: string): { source: string, library: string } | undefined {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const defaultLib = join(
    homedir(),
    '.cache/craft/toolchain',
    `zig-js-slim-${arch}-macos.${minimumSystemVersion}`,
    'lib/libzig-js.a',
  )
  const envSrc = process.env.CRAFT_ZIG_JS_SOURCE?.trim()
  const envLib = process.env.CRAFT_ZIG_JS_LIB?.trim()
  const source = envSrc ? resolve(envSrc) : join(homedir(), 'Code/Libraries/zig-js')
  const library = envLib ? resolve(envLib) : defaultLib

  if (existsSync(library) && existsSync(join(source, 'include/module.modulemap')))
    return { source, library }
  return undefined
}

function hostCacheKey(minimumSystemVersion: string, slimLib?: string): string {
  const hash = createHash('sha256')
  hash.update(`minimumSystemVersion:${minimumSystemVersion}`)
  if (slimLib && existsSync(slimLib)) {
    hash.update('zig-js-slim')
    hash.update(String(statSync(slimLib).size))
    hash.update(String(Math.floor(statSync(slimLib).mtimeMs)))
  }
  const entryPath = Bun.resolveSync('craft-native/macos', root)
  hash.update(readFileSync(entryPath))
  const templates = join(dirname(entryPath), '../templates')
  if (existsSync(templates)) {
    for (const file of readdirSync(templates).sort())
      hash.update(readFileSync(join(templates, file)))
  }
  return hash.digest('hex').slice(0, 16)
}

function compileThinMacosLauncher(outBinary: string, scratch: string, minimumSystemVersion: string): string {
  mkdirSync(scratch, { recursive: true })
  const srcPath = join(scratch, 'launcher.c')
  writeFileSync(srcPath, THIN_MACOS_LAUNCHER_C)
  execFileSync('xcrun', [
    'clang',
    '-O2',
    `-mmacosx-version-min=${minimumSystemVersion}`,
    srcPath,
    '-o',
    outBinary,
  ], { stdio: 'inherit' })
  chmodSync(outBinary, 0o755)
  return outBinary
}

function buildCompactIcns(sourcePng: string, outIcns: string, scratch: string): void {
  const specs: Array<{ type: string, size: number }> = [
    { type: 'icp4', size: 16 },
    { type: 'icp5', size: 32 },
    { type: 'icp6', size: 64 },
    { type: 'ic07', size: 128 },
    { type: 'ic08', size: 256 },
    { type: 'ic09', size: 512 },
    { type: 'ic10', size: 1024 },
  ]
  mkdirSync(scratch, { recursive: true })
  const chunks: Buffer[] = []
  for (const spec of specs) {
    const sizedPng = join(scratch, `icon-${spec.size}.png`)
    execFileSync('sips', ['-z', String(spec.size), String(spec.size), sourcePng, '--out', sizedPng], { stdio: 'ignore' })
    const pngBytes = readFileSync(sizedPng)
    const header = Buffer.alloc(8)
    header.write(spec.type, 0, 4, 'ascii')
    header.writeUInt32BE(8 + pngBytes.length, 4)
    chunks.push(header, pngBytes)
  }
  const totalLen = 8 + chunks.reduce((sum, b) => sum + b.length, 0)
  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(totalLen, 4)
  mkdirSync(dirname(outIcns), { recursive: true })
  writeFileSync(outIcns, Buffer.concat([fileHeader, ...chunks]))
}

async function bundleNativeAgent(entrypoint: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    format: 'esm',
    minify: true,
    define: {
      'import.meta.main': 'false',
    },
    plugins: [{
      name: 'mail-agent-pruner',
      setup(build) {
        for (const regex of PRUNED_SERVER_PACKAGES) {
          build.onResolve({ filter: regex }, args => ({
            path: args.path,
            namespace: 'mail-pruned',
          }))
        }
        build.onLoad({ filter: /.*/, namespace: 'mail-pruned' }, () => ({
          contents: PRUNED_MODULE_SHIM,
          loader: 'js',
        }))
      },
    }],
  })
  if (!built.success)
    throw new Error(`Bundling Mail NativeAgent failed: ${built.logs.map(l => l.message).join('; ')}`)
  const output = built.outputs[0]
  if (!output)
    throw new Error('Bundling Mail NativeAgent produced no output.')
  return output.text()
}

function assertNoWebKitOrBun(appPath: string, executableName: string): void {
  const agentBin = join(appPath, 'Contents/MacOS', executableName)
  const hostBin = join(appPath, 'Contents/MacOS/craft-runtime')
  if (existsSync(agentBin) && looksLikeBunExecutable(agentBin))
    throw new Error(`${agentBin} embeds the Bun runtime; expected thin Mach-O launcher.`)
  if (existsSync(hostBin) && looksLikeBunExecutable(hostBin))
    throw new Error(`${hostBin} embeds the Bun runtime; expected pure Craft AppKit host.`)

  for (const bin of [agentBin, hostBin].filter(p => existsSync(p))) {
    const linked = execFileSync('xcrun', ['otool', '-L', bin], { encoding: 'utf8' })
    if (/WebKit\.framework|JavaScriptCore\.framework/i.test(linked))
      throw new Error(`${basename(bin)} unexpectedly links WebKit or system JavaScriptCore:\n${linked}`)
  }
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check-only')
  const installing = process.argv.includes('--install')
  const launching = process.argv.includes('--launch') || process.env.STACKS_DESKTOP_LAUNCH === '1'
  const pkg = existsSync(join(root, 'package.json'))
    ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }
    : {}
  const config = await loadMacosDesktop(root, pkg.version)
  if (!config)
    throw new Error('config/desktop.ts has no macos section.')

  const errors = validateMacosDesktop(config)
  if (errors.length)
    throw new Error(`config/desktop.ts macos is not buildable:\n${errors.map(e => `  - ${e}`).join('\n')}`)

  const screens = Object.fromEntries(
    Object.entries(macosScreens(config)).map(([name, file]) => [name, join(root, file)]),
  )
  for (const [name, file] of Object.entries(screens)) {
    if (!existsSync(file))
      throw new Error(`macos.nativeScreens: screen "${name}" points to ${file}, which does not exist.`)
  }

  const customOut = argValue('--output-dir') || process.env.MAIL_DESKTOP_OUTPUT_DIR
  const output = customOut ? resolve(root, customOut) : macosOutputDirectory(root, config)
  const work = join(output, '.native-build')
  mkdirSync(work, { recursive: true })

  // 1. Compile STX native screens (Main + Settings)
  const { compileNativeBundle } = await import('@stacksjs/stx/native')
  const nativeBundlePath = join(work, 'native-screen.js')
  console.log('[mail-desktop] Compiling STX native screens (Main, Settings)...')
  const compiled = await compileNativeBundle({
    screens,
    initialScreen: config.initialScreen,
    minify: !checkOnly,
    outFile: nativeBundlePath,
    root,
  })
  const problems = (compiled.diagnostics ?? []).filter((item: { message?: string }) => item.message !== 'dropped-subtree: script')
  for (const item of problems)
    console.warn(`[stx] ${item.file ? `${item.file}: ` : ''}${item.message}`)
  if (problems.some((item: { level?: string }) => item.level === 'error'))
    throw new Error('Native STX desktop screens failed to compile.')

  const nativeBundle = compiled.outFile ?? nativeBundlePath
  console.log(`[mail-desktop] Compiled native STX bundle: ${nativeBundle}`)

  if (checkOnly) {
    console.log('[mail-desktop] Desktop config and native STX screens verified.')
    return
  }

  if (process.platform !== 'darwin')
    throw new Error('Full Craft AppKit macOS app builds require macOS.')

  // 2. Build or reuse pure Craft AppKit host (ZERO WebKit)
  const slimZigJs = resolveSlimZigJs(config.minimumSystemVersion)
  const key = hostCacheKey(config.minimumSystemVersion, slimZigJs?.library)
  const hostDirectory = join(root, 'storage/framework/desktop/host', key)
  const hostBinary = join(hostDirectory, 'craft-native-macos')

  if (!existsSync(hostBinary)) {
    console.log(`[mail-desktop] Building pure Craft AppKit host (${slimZigJs ? 'slim ReleaseSmall zig-js' : 'pinned zig-js'})...`)
    const { buildMacOSNative, resolveZig } = await import('craft-native/macos')
    mkdirSync(hostDirectory, { recursive: true })
    await buildMacOSNative({
      outdir: hostDirectory,
      nativeBundle,
      minimumSystemVersion: config.minimumSystemVersion,
      ...(slimZigJs ? { zigJS: slimZigJs, zig: process.env.CRAFT_ZIG || await resolveZig() } : {}),
    })
  }
  else {
    console.log(`[mail-desktop] Reusing cached Craft AppKit host (${formatMB(statSync(hostBinary).size)})`)
  }

  // 3. Compile compact native Mach-O launcher + bundle local IMAP/SMTP/SQLite NativeAgent
  const launcherBinary = compileThinMacosLauncher(
    join(work, 'mail-thin-launcher'),
    join(work, 'launcher-src'),
    config.minimumSystemVersion,
  )
  const launcherModule = Bun.resolveSync('@stacksjs/desktop-build/agent-launcher', root)
  const nativeAgentEntry = resolve(root, config.agent?.entry || 'app/Desktop/NativeAgent.ts')
  const agentBootEntry = join(work, 'agent-boot-entry.ts')
  writeFileSync(agentBootEntry, [
    '// Generated by scripts/build-desktop.ts',
    `import process from 'node:process'`,
    `import { findAgentManifest, readAgentManifest, runDesktopAgentApp } from ${JSON.stringify(launcherModule)}`,
    `import nativeAgentHandler from ${JSON.stringify(nativeAgentEntry)}`,
    '',
    'const file = findAgentManifest()',
    'if (!file) {',
    `  console.error('No desktop-agent.json beside this executable, and STACKS_DESKTOP_AGENT_MANIFEST is not set.')`,
    '  process.exit(1)',
    '}',
    'const manifest = readAgentManifest(file)',
    'process.exit(await runDesktopAgentApp({',
    '  manifest,',
    '  handler: () => Promise.resolve(nativeAgentHandler),',
    '}))',
    '',
  ].join('\n'))

  const agentBundleJs = await bundleNativeAgent(agentBootEntry)
  console.log(`[mail-desktop] Bundled Mail NativeAgent: ${formatKB(Buffer.byteLength(agentBundleJs))}`)

  // 4. Build Retina AppIcon.icns
  let icnsPath: string | undefined
  if (config.icon) {
    const iconSrc = resolve(root, config.icon)
    if (existsSync(iconSrc) && !iconSrc.endsWith('.icns')) {
      icnsPath = join(work, 'AppIcon.icns')
      buildCompactIcns(iconSrc, icnsPath, join(work, 'icon-scratch'))
      console.log(`[mail-desktop] Built Retina AppIcon.icns: ${formatKB(statSync(icnsPath).size)}`)
    }
  }

  // 5. Assemble Mail.app with Craft host + local agent
  const distribution = (argValue('--distribution') || process.env.DESKTOP_DISTRIBUTION || 'development') as 'development' | 'developer-id'
  const signingIdentity = argValue('--identity')
    || process.env.DESKTOP_SIGNING_IDENTITY?.trim()
    || (distribution === 'developer-id' ? findDeveloperIdIdentity() : findDevelopmentIdentity())
    || '-'

  const agentPort = config.agent?.port ?? 47911
  const effectiveConfig = {
    ...config,
    ...(icnsPath ? { icon: icnsPath } : {}),
    agent: config.agent ?? {
      entry: 'app/Desktop/NativeAgent.ts',
      appRoutes: false,
      port: agentPort,
    },
  }

  const assembled = assembleMacosApp({
    root,
    config: effectiveConfig,
    output,
    host: hostBinary,
    nativeBundle,
    distribution,
    signingIdentity,
    unsandboxed: true,
    agent: {
      launcher: launcherBinary,
      manifest: {
        appName: config.appName,
        bundleId: config.bundleId,
        version: config.version,
        hostArguments: agentHostArguments(config),
        port: agentPort,
        appRoutes: false,
      },
    },
  })

  // 6. Stage agent.js & stamp loopback apiUrl into craft-app.json
  const agentDst = join(assembled.appPath, 'Contents/Resources/agent.js')
  writeFileSync(agentDst, agentBundleJs)
  chmodSync(agentDst, 0o644)

  const craftAppJsonPath = join(assembled.appPath, 'Contents/Resources/craft-app.json')
  if (existsSync(craftAppJsonPath)) {
    const craftApp = JSON.parse(readFileSync(craftAppJsonPath, 'utf8')) as Record<string, unknown>
    craftApp.apiUrl = `http://127.0.0.1:${agentPort}`
    writeFileSync(craftAppJsonPath, `${JSON.stringify(craftApp, null, 2)}\n`)
  }

  // 7. Re-sign outer bundle cleanly after staging agent.js and craft-app.json
  const signArgs = [
    'codesign',
    '--force',
    '--options',
    'runtime',
    ...(signingIdentity === '-' ? [] : ['--timestamp']),
    '--entitlements',
    assembled.entitlementsPath,
    '--sign',
    signingIdentity,
    assembled.appPath,
  ]
  execFileSync(signArgs[0]!, signArgs.slice(1), { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', assembled.appPath], { stdio: 'inherit' })
  assertNoWebKitOrBun(assembled.appPath, config.executable)

  rmSync(work, { recursive: true, force: true })
  console.log(`[mail-desktop] Built ${assembled.appPath} (pure Craft AppKit + local IMAP/SMTP agent, ZERO WebKit)`)

  let launchTarget = assembled.appPath
  if (installing) {
    const installDir = argValue('--install-dir') || '/Applications'
    const installedApp = join(installDir, `${config.appName}.app`)
    console.log(`[mail-desktop] Installing to ${installedApp}...`)
    rmSync(installedApp, { recursive: true, force: true })
    execFileSync('ditto', [assembled.appPath, installedApp], { stdio: 'inherit' })
    try {
      execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', installedApp], { stdio: 'ignore' })
    }
    catch {}
    launchTarget = installedApp
    console.log(`[mail-desktop] Installed ${installedApp}`)
  }

  if (launching) {
    console.log(`[mail-desktop] Launching ${launchTarget}...`)
    Bun.spawn(['open', '-a', launchTarget], { stdout: 'inherit', stderr: 'inherit' })
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})

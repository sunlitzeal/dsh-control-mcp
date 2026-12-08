import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const HOST_DIR = path.join(ROOT, 'host')
const DIST_DIR = path.join(ROOT, 'dist')

function findPnpmCjs() {
  const candidates = [
    path.resolve(path.dirname(process.execPath), '../../pnpm/bin/pnpm.cjs'),
    path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function packHost() {
  const hostPkg = JSON.parse(fs.readFileSync(path.join(HOST_DIR, 'package.json'), 'utf8'))
  const tgzName = `${hostPkg.name}-${hostPkg.version}.tgz`
  fs.mkdirSync(DIST_DIR, { recursive: true })

  const pnpmCjs = findPnpmCjs()
  if (pnpmCjs) {
    execFileSync(process.execPath, [pnpmCjs, 'pack'], { cwd: HOST_DIR, stdio: 'inherit' })
  } else {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack'], { cwd: HOST_DIR, stdio: 'inherit' })
  }

  const srcTgz = path.join(HOST_DIR, tgzName)
  const dstTgz = path.join(DIST_DIR, tgzName)
  if (!fs.existsSync(srcTgz)) {
    throw new Error(`Expected packed tarball not found at ${srcTgz}`)
  }
  fs.renameSync(srcTgz, dstTgz)
  console.log(`Packed host plugin tarball: ${dstTgz}`)
  return dstTgz
}

packHost()

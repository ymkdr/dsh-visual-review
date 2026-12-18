/** Git worktree helpers for isolated UI delegation. Node built-ins only. */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 120000

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Normalize one repo-relative UI file or directory; reject traversal and globs. */
export function normalizeAllowedPath(value) {
  if (typeof value !== 'string') throw new Error('allowedPaths 中的每一项必须是字符串。')
  const raw = value.trim().replaceAll('\\', '/')
  if (raw === '') throw new Error('allowedPaths 不能包含空路径。')
  if (/[\0\r\n]/u.test(raw)) throw new Error('allowedPaths 不能包含控制字符。')
  if (/[*?[\]{}]/u.test(raw)) throw new Error(`allowedPaths 只接受具体文件或目录，不接受通配符：${value}`)
  if (raw === '.' || raw === './') throw new Error('allowedPaths 不能是整个仓库 "."；请明确授权 UI 文件或目录，避免把后端也交给 UI 专员。')
  if (raw.startsWith('/') || /^[A-Za-z]:/u.test(raw) || isAbsolute(value)) throw new Error(`allowedPaths 必须是仓库相对路径：${value}`)
  if(raw.split('/').includes('..')||raw.split('/').includes('.git'))throw Error('禁止父目录或 Git 元数据')
  const normalized = posix.normalize(raw).replace(/^\.\/+/u, '').replace(/\/+$/u, '')
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`allowedPaths 必须位于项目仓库内：${value}`)
  }
  return normalized
}

export function normalizeAllowedPaths(values) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('allowedPaths 至少需要一个 UI 文件或目录。')
  if (values.length > 20) throw new Error('allowedPaths 最多 20 项；请合并相邻 UI 目录。')
  const unique = []
  for (const value of values) {
    const normalized = normalizeAllowedPath(value)
    if (!unique.includes(normalized)) unique.push(normalized)
  }
  return unique
}

export function isPathAllowed(filePath, allowedPaths) {
  const file = filePath.replaceAll('\\', '/').replace(/^\.\/+/u, '').replace(/\/+$/u, '')
  return allowedPaths.some((allowed) => file === allowed || file.startsWith(`${allowed}/`))
}

async function runGit(args, { cwd, signal, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd, signal: combined, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    })
    return { stdout, stderr }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    if (timeout.aborted) throw new Error(`git 操作超时（${timeoutMs} ms）`)
    const detail = error && typeof error === 'object' && typeof error.stderr === 'string' ? error.stderr.trim() : ''
    throw new Error(`git ${args.slice(0, 5).join(' ')} 失败：${detail || messageOf(error)}`)
  }
}

export async function findGitRoot(cwd, signal) {
  try {
    const { stdout } = await runGit(['-C', cwd, 'rev-parse', '--show-toplevel'], { signal })
    const root = stdout.trim()
    if (root === '') throw new Error('Git 返回了空的仓库根目录')
    return resolve(root)
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`UI 委派需要当前项目是已初始化并至少有一次提交的 Git 仓库（当前目录：${cwd}）。${messageOf(error)}`)
  }
}

async function assertCleanWorktree(repoRoot, signal) {
  const { stdout } = await runGit(['-C', repoRoot, 'status', '--porcelain', '--untracked-files=normal'], { signal })
  const lines = stdout.split(/\r?\n/u).filter((line) => line.length > 0)
  if (lines.length === 0) return
  const preview = lines.slice(0, 8).join('\n')
  const more = lines.length > 8 ? `\n…另有 ${lines.length - 8} 项` : ''
  throw new Error(`当前 Git 工作区不干净，无法创建与 HEAD 一致的隔离工作区。未提交内容不会复制到新 worktree。请先由 DeepSeek 提交或清理以下改动再重试：\n${preview}${more}`)
}

/** Create a disposable branch/worktree outside the project and leave the parent cwd untouched. */
export async function createIsolatedWorktree(cwd, { signal, worktreeParent } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') throw new Error('无法确定当前项目目录。')
  let repoRoot
  try {repoRoot=await findGitRoot(cwd,signal)} catch(error){if(signal?.aborted||!messageOf(error).includes('not a git repository'))throw error; return snapshot(cwd,signal,worktreeParent)}
  let baseCommit
  try {
    const { stdout } = await runGit(['-C', repoRoot, 'rev-parse', 'HEAD'], { signal })
    baseCommit = stdout.trim()
    if (!/^[0-9a-f]{40,}$/iu.test(baseCommit)) throw new Error('HEAD 不是有效的 commit 对象')
  } catch (error) {
    if (signal?.aborted) throw error
    return snapshot(repoRoot,signal,worktreeParent)
  }
  try {await assertCleanWorktree(repoRoot,signal)}catch(error){if(!messageOf(error).includes('工作区不干净'))throw error;return snapshot(repoRoot,signal,worktreeParent)}
  const hex = randomBytes(4).toString('hex')
  const id = `ui-${hex}`
  const branch = `ui/${hex}`
  const parent = worktreeParent ?? join(tmpdir(), 'dsh-ui-delegations')
  await mkdir(parent, { recursive: true })
  const worktreePath = join(parent, id)
  await runGit(['-C', repoRoot, 'worktree', 'add', '-b', branch, worktreePath, baseCommit], { signal })
  return { id, repoRoot, branch, worktreePath, baseCommit }
}

/** Read factual changes after the specialist finishes; never modifies the worktree. */
export async function collectWorktreeStatus(record, { signal } = {}) {
  const { worktreePath, baseCommit, allowedPaths } = record
  if (typeof worktreePath !== 'string' || typeof baseCommit !== 'string' || !Array.isArray(allowedPaths)) {
    throw new Error('UI 委派记录缺少 worktreePath、baseCommit 或 allowedPaths。')
  }
  const changed = new Set()
  // --no-renames makes both the deleted old path and the added new path visible to the scope audit.
  const { stdout: diffNames } = await runGit(['-C', worktreePath, 'diff', '--no-renames', '--name-only', '-z', baseCommit], { signal })
  for (const name of diffNames.split('\0')) if (name !== '') changed.add(name.replaceAll('\\', '/'))
  const { stdout: untracked } = await runGit(['-C', worktreePath, 'ls-files', '--others', '--exclude-standard', '-z'], { signal })
  for (const name of untracked.split('\0')) if (name !== '') changed.add(name.replaceAll('\\', '/'))
  const { stdout: statusOut } = await runGit(['-C', worktreePath, 'status', '--porcelain', '--untracked-files=normal'], { signal })
  const { stdout: ignoredOut } = await runGit(['-C', worktreePath, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { signal })
  const { stdout: headOut } = await runGit(['-C', worktreePath, 'rev-parse', 'HEAD'], { signal })
  const changedFiles = [...changed].sort()
  return {
    changedFiles,
    outOfScopeFiles: changedFiles.filter((file) => !isPathAllowed(file, allowedPaths)),
    ignoredEntries: ignoredOut.split('\0').filter(Boolean).map((name) => name.replaceAll('\\', '/')).sort(),
    headCommit: headOut.trim(),
    baseCommit,
    dirty: statusOut.trim() !== '',
  }
}

/** Summarize actual recorded activity from a child Session log (never its prose claims). */
export function summarizeProcess(events) {
  const toolCounts = new Map()
  let steps = 0
  let assistantMessages = 0
  let rootToolCalls = 0
  let nestedToolCalls = 0
  let toolFailures = 0
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
  let usageReported = false
  for (const event of Array.isArray(events) ? events : []) {
    const data = event?.data && typeof event.data === 'object' ? event.data : {}
    if (event?.type === 'step/start') steps += 1
    else if (event?.type === 'assistant/message') {
      assistantMessages += 1
      if (data.usage && typeof data.usage === 'object') {
        usageReported = true
        for (const key of Object.keys(usage)) {
          const value = Number(data.usage[key])
          if (Number.isFinite(value) && value > 0) usage[key] += value
        }
      }
    } else if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch') {
      if (event.type === 'tool/call') rootToolCalls += 1
      else nestedToolCalls += 1
      const name = typeof data.name === 'string' && data.name !== '' ? data.name : 'unknown'
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
      const failed = event.type === 'tool/ptc-dispatch' ? data.isError === true : false
      if (failed) toolFailures += 1
    } else if (event?.type === 'tool/result') {
      if (data.error !== undefined || data.message?.isError === true) toolFailures += 1
    }
  }
  const tools = [...toolCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  return {
    steps,
    assistantMessages,
    toolCalls: rootToolCalls + nestedToolCalls,
    rootToolCalls,
    nestedToolCalls,
    toolFailures,
    tools,
    usage: usageReported ? usage : null,
  }
}

/** Compare the main checkout against the baseline after a delegation. Advisory only. */
export async function inspectMainWorkspace(repoRoot, baseCommit, { signal, snapshot } = {}) {
  if(snapshot) throw Error('快照项目请手动比对源文件，保护并行修改')
  const { stdout: headOut } = await runGit(['-C', repoRoot, 'rev-parse', 'HEAD'], { signal })
  const { stdout: statusOut } = await runGit(['-C', repoRoot, 'status', '--porcelain', '--untracked-files=all'], { signal })
  const changes = statusOut.split(/\r?\n/u).filter(Boolean).slice(0, 20)
  const head = headOut.trim()
  return { head, headChanged: head !== baseCommit, dirty: changes.length > 0, changes }
}
async function snapshot(root,signal,worktreeParent){
  const {mkdtemp,opendir,copyFile,lstat}=await import('node:fs/promises')
  const pool=worktreeParent??join(tmpdir(),'dsh-ui-delegations')
  await mkdir(pool,{recursive:true})
  const path=await mkdtemp(join(pool,'ui-'))
  const id='ui-'+randomBytes(4).toString('hex'), branch='ui/'+id
  let count=0,size=0
  const tracked = await runGit(['-C',root,'ls-files','-z','--cached','--others','--exclude-standard'],{signal}).then(r=>new Set(r.stdout.split('\0')),e=>{if(!messageOf(e).includes('not a git repository'))throw e;return null})
  async function copy(dir,output,depth){
    if(depth>30)throw Error('项目层级超过限制')
    for await(const e of await opendir(dir)){
      signal?.throwIfAborted()
      const from=join(dir,e.name),to=join(output,e.name)
      if(from===pool||e.name.startsWith('.')||/^(node_modules|vendor|dist|build|coverage|target|__pycache__|out)$|secret|credential|private.key|\.(pem|key|pfx|sqlite|db|log)$/i.test(e.name)) continue
      const stat=await lstat(from)
      if(stat.isSymbolicLink())continue
      if(stat.isDirectory()){await mkdir(to);await copy(from,to,depth+1)}
      else if(stat.isFile()){
        if(tracked&&!tracked.has(from.slice(root.length+1).replaceAll('\\','/')))continue
        size+=stat.size
        if(++count>5000||size>100*1024*1024)throw Error('快照超过 5000 文件或 100 MiB，请缩小项目目录')
        await copyFile(from,to)
      }
    }
  }
  await copy(root,path,0)
  const git=(...args)=>runGit(['-C',path,'-c','core.hooksPath=disabled-hooks',...args],{signal})
  await git('init','-b',branch)
  await git('add','-f','--','.')
  await git('-c','user.name=UI Snapshot','-c','user.email=ui@example.invalid','commit','--allow-empty','--no-gpg-sign','-m','UI snapshot')
  return {snapshot:true,repoRoot:root,worktreePath:path,id,branch,baseCommit:(await git('rev-parse','HEAD')).stdout.trim()}
}

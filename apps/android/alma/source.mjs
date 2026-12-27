// Shared by both clients. Only fetch the pinned public commit, never a moving branch.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const revision = 'e41fc31d3562406bacd6344a3b66081da82242f7'
export const here = dirname(fileURLToPath(import.meta.url))
export const source = resolve(process.env.UBRAIN_ALMA_SOURCE || resolve(here, '../../../dist/alma/upstream'))
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','inherit'] })
export function checkout() {
  if (!existsSync(source) && !process.env.UBRAIN_ALMA_SOURCE) {
    mkdirSync(dirname(source), {recursive:true})
    const stage = mkdtempSync(source + '-')
    try {
      git(stage,'init','-q')
      git(stage,'fetch','--depth=1','--quiet','https://github.com/yetone/alma.git',revision)
      git(stage,'checkout','--detach','-q',revision)
      renameSync(stage,source)
    } finally { rmSync(stage,{recursive:true,force:true}) }
  }
  if (git(source,'rev-parse','HEAD').trim() !== revision ||
      git(source,'status','--porcelain','--untracked-files=no').trim()) {
    throw new Error('请使用指定版本的干净 Alma 源码目录 ' + revision)
  }
  return source
}

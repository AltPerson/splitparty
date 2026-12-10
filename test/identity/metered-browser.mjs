// Local-only browser benchmark. The fixture Worker wraps the application with D1 meters.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import process from 'node:process'

const port = Number(process.argv[2])
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Supply a local port')
const state = mkdtempSync(join(tmpdir(), 'splitparty-metered-browser-'))
const config = JSON.parse(readFileSync('test/identity/wrangler.jsonc', 'utf8'))
config.main = resolve('test/identity/worker.ts')
config.d1_databases[0].migrations_dir = resolve('migrations')
config.vars = {ALLOW_LOCAL_HTTP:'true'}
const assets = join(state,'client')
cpSync(resolve('dist/client'),assets,{recursive:true})
config.assets = {...JSON.parse(readFileSync('wrangler.jsonc','utf8')).assets,directory:assets,run_worker_first:['/api','/api/*','/__fixture','/__test-capacity-*']}
const path = join(state,'wrangler.json')
writeFileSync(path,JSON.stringify(config))
const wrangler = resolve('node_modules/wrangler/bin/wrangler.js')
const local = ['--config',path,'--persist-to',state]
for (const args of [['d1','migrations','apply','DB','--local'],['dev','--local','--ip','127.0.0.1','--port',String(port)]]) {
  const run = spawnSync(process.execPath,[wrangler,...args,...local],{stdio:'inherit'})
  if (run.error) throw run.error
  if (run.status !== 0) process.exit(run.status ?? 1)
}

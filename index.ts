import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerCodemodeGoal } from './src/codemode.ts'
import { registerDoclingSetup } from './src/docling.ts'
import { registerGrepd } from './src/grepd.ts'
import { registerOutputHook } from './src/hook.ts'
import { registerReadOverride } from './src/read.ts'

export default function outClassify(pi: ExtensionAPI): void {
  registerReadOverride(pi)
  registerCodemodeGoal(pi)
  // Shared by PDF reads and grepd: whether Docling may be installed, and its installation.
  const doclingOptions = registerDoclingSetup(pi)
  registerOutputHook(pi, doclingOptions)
  registerGrepd(pi, doclingOptions)
}

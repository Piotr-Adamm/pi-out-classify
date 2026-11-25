import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerCodemodeGoal } from './src/codemode.ts'
import { registerDoclingSetup } from './src/docling.ts'
import { registerOutputHook } from './src/hook.ts'
import { registerReadOverride } from './src/read.ts'

export default function outClassify(pi: ExtensionAPI): void {
  registerReadOverride(pi)
  registerCodemodeGoal(pi)
  // Whether Docling may be installed, and its installation.
  registerOutputHook(pi, registerDoclingSetup(pi))
}

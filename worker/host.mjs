import { registerScm } from './main.mjs'
import { serve } from './paired.mjs'

export default function activate(orca) {
  const busy = new Set()
  return { dispose: serve(orca, (api, session) => registerScm(api, undefined, busy, session)) }
}

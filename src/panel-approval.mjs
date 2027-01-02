import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { applyControl } from './panel-controls.mjs'

const dialog = `on run argv
  set answer to display dialog (item 1 of argv) with title "Anvil Router • MCP" buttons {"Cancel", "Apply"} default button "Cancel" cancel button "Cancel" with icon caution giving up after 45
  if gave up of answer then return "timeout"
  return button returned of answer
end run`

let pending = false
export async function requestControl(input) {
  if (process.platform !== 'darwin') throw new Error('Use Orca or CLI on this platform')
  if (pending) throw new Error('Awaiting confirmation')
  const { action, id, value, plugin } = input
  if (!['setting','extension','catalog','ide','backend','promote','reset','add'].includes(action)
    || typeof id !== 'string' || !id || id.length > 160 || /[\p{Cc}\p{Cf}]/u.test(id)
    || !['string','boolean','undefined'].includes(typeof value)
    || (typeof value === 'string' && !/^[a-z-]{1,16}$/.test(value))) throw new Error('Invalid control request')
  const details = action === 'add' ? JSON.stringify(plugin) : ''
  if (action === 'add' && (!details || details.length > 700 || /[\p{Cf}]/u.test(details))) throw new Error('Invalid plugin details')
  const message = [
    'Apply only if you requested this change. Extensions can run code. Removing an IDE integration can delete its plugin files.',
    action + ' → ' + id + (value === undefined ? '' : ' = ' + value), details,
  ].join('\n\n')
  pending = true
  try {
    const result = await promisify(execFile)('/usr/bin/osascript', ['-e', dialog, message], { timeout: 50000 }).catch(() => null)
    if (result?.stdout.trim() !== 'Apply') throw new Error('Change cancelled or confirmation unavailable')
    applyControl({ action, id, value, plugin })
  } finally {
    pending = false
  }
}

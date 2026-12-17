// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { ASSUMPTION_POLICY } from './constants.js'

/** The subset of resolved settings that controls the standing assumption instruction. */
export interface AssumptionPolicySettings {
  assumeDefaults?: boolean
  assumptionPolicy?: string
}

/** Attach the standing instruction when the deployment wants it. */
export function withAssumptionPolicy(settings: AssumptionPolicySettings, message: string): string {
  if (settings.assumeDefaults !== true) return message
  if (message.includes('ask_user_question')) return message
  const custom = typeof settings.assumptionPolicy === 'string' ? settings.assumptionPolicy.trim() : ''
  const policy = custom === '' ? ASSUMPTION_POLICY : custom
  /* Full-width brackets only when the text itself is Chinese. */
  const brackets = /[\u3400-\u9fff]/.test(policy) ? ['（', '）'] : ['(', ')']
  return `${message}\n\n${brackets[0]}${policy}${brackets[1]}`
}

/**
 * Strict CLI argument parser shared by database scripts.
 *
 * Supports both `--flag value` and `--flag=value` while refusing to swallow a
 * following `--other-flag` as the value when a flag value is omitted.
 */

export function parseFlag(argv, name, fallback = undefined) {
  const prefix = `${name}=`
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === name) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`参数 ${name} 缺少取值`)
      }
      return next
    }
    if (token.startsWith(prefix)) {
      const value = token.slice(prefix.length)
      if (!value) throw new Error(`参数 ${name} 缺少取值`)
      return value
    }
  }
  return fallback
}

export function hasFlag(argv, name) {
  return argv.includes(name)
}

export function parseNonNegativeInt(raw, label, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    throw new Error(`参数 ${label} 必须是非负整数，收到：${text}`)
  }
  return Number.parseInt(text, 10)
}

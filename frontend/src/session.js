import { api } from './api.js'
import { isAbortError } from './lib/dom.js'

let currentUser = null
let currentLoaded = false
let pending = null
let sessionVersion = 0
const listeners = new Set()

const ROLE_LABELS = {
  member: '成员',
  reviewer: '审核员',
  admin: '管理员',
}

export function roleLabel(role) {
  return ROLE_LABELS[role] ?? '成员'
}

export function getUser() {
  return currentUser
}

export function hasLoadedSession() {
  return currentLoaded
}

export function onSessionChange(listener) {
  listeners.add(listener)
  listener(currentUser)
  return () => listeners.delete(listener)
}

function setUser(user) {
  currentUser = user ?? null
  currentLoaded = true
  for (const listener of listeners) {
    try { listener(currentUser) } catch (error) {
      console.error('[szms] session listener failed:', error)
    }
  }
}

export async function refreshSession({ throwOnError = false } = {}) {
  if (!pending) {
    const startVersion = sessionVersion
    pending = (async () => {
      try {
        const result = await api.me()
        if (startVersion !== sessionVersion) return currentUser
        setUser(result.user ?? null)
        return currentUser
      } finally {
        pending = null
      }
    })()
  }
  try {
    return await pending
  } catch (error) {
    if (isAbortError(error) || throwOnError) throw error
    return currentUser
  }
}

export async function loginWithInvite(code) {
  const result = await api.login(code)
  sessionVersion += 1
  setUser(result.user ?? null)
  return currentUser
}

export async function logout() {
  await api.logout()
  sessionVersion += 1
  setUser(null)
}

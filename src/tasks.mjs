import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, ensureDataDir, getDataDir } from './config.mjs'

const MAX_TASKS = 30

function tasksFilePath(dataDir = getDataDir()) {
  return join(dataDir, 'tasks.json')
}

function readTasks(dataDir = getDataDir()) {
  const filePath = tasksFilePath(dataDir)
  try {
    if (existsSync(filePath)) {
      const raw = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
      if (Array.isArray(raw)) return raw
      if (Array.isArray(raw?.tasks)) return raw.tasks
    }
  } catch {
    // Fallback to empty list if tasks file is malformed
  }
  return []
}

function writeTasks(tasks, dataDir = getDataDir()) {
  ensureDataDir(dataDir)
  const trimmed = tasks.slice(0, MAX_TASKS)
  atomicWriteFileSync(tasksFilePath(dataDir), JSON.stringify({ tasks: trimmed }, null, 2) + '\n')
  return trimmed
}

export function createTask({ kind = 'route', task = '', tier = 'medium', cwd = '' } = {}, dataDir = getDataDir()) {
  const now = new Date().toISOString()
  const entry = {
    id: `task_${randomBytes(6).toString('hex')}`,
    status: 'running',
    kind: String(kind || 'route'),
    task: String(task || '').slice(0, 500),
    tier: String(tier || 'medium'),
    cwd: String(cwd || ''),
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    result: null,
    error: null,
  }
  const tasks = readTasks(dataDir)
  tasks.unshift(entry)
  writeTasks(tasks, dataDir)
  return entry
}

export function completeTask(id, result, dataDir = getDataDir()) {
  if (!id) return null
  const tasks = readTasks(dataDir)
  const idx = tasks.findIndex((t) => t && t.id === id)
  if (idx === -1) return null
  const now = new Date().toISOString()
  tasks[idx] = {
    ...tasks[idx],
    status: 'completed',
    result: result ?? null,
    error: null,
    updatedAt: now,
    completedAt: now,
  }
  writeTasks(tasks, dataDir)
  return tasks[idx]
}

export function failTask(id, error, dataDir = getDataDir()) {
  if (!id) return null
  const tasks = readTasks(dataDir)
  const idx = tasks.findIndex((t) => t && t.id === id)
  if (idx === -1) return null
  const now = new Date().toISOString()
  tasks[idx] = {
    ...tasks[idx],
    status: 'failed',
    error: error instanceof Error ? error.message : String(error ?? 'Unknown error'),
    updatedAt: now,
    completedAt: now,
  }
  writeTasks(tasks, dataDir)
  return tasks[idx]
}

export function getTask(id, dataDir = getDataDir()) {
  if (!id) return null
  const tasks = readTasks(dataDir)
  return tasks.find((t) => t && t.id === id) || null
}

export function listTasks(dataDir = getDataDir()) {
  return readTasks(dataDir)
}

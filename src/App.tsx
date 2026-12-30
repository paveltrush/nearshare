import { useEffect, useRef, useState } from 'react'

import './App.css'
import { track} from './analytics/posthog'
import posthog from './analytics/posthog'
import { trackFileConversion, trackTextConversion } from './analytics/googleAds'
import ExitSurvey from './survey/ExitSurvey'
import SiteFooter from './pages/SiteFooter'
import { getConnectionRoute } from './connectionRoute'


type Screen = 'home' | 'send' | 'receive'
type SenderStep = 'connect' | 'files' | 'success'
type SentFile = { name: string; size: number }
type ShareMode = 'files' | 'text'
type ReceivedText = { id: string; text: string; receivedAt: number }
type PendingTextAck = { resolve: () => void; reject: (error: Error) => void; timeoutId: number }



type ServerMessage = {
  type: string
  code?: string
  sessionId?: string
  message?: string
  reason?: string
  expiresInSeconds?: number
  offer?: RTCSessionDescriptionInit
  answer?: RTCSessionDescriptionInit
  candidate?: RTCIceCandidateInit
  iceServers?: RTCIceServer[]
}



type TransferMessage =
  | { type: 'file-start'; transferId: string; name: string; size: number; mimeType: string; lastModified?: number }
  | { type: 'file-ready'; transferId: string; resumeFrom?: number }
  | { type: 'file-batch-end'; transferId: string; expectedReceivedBytes: number }
  | { type: 'file-chunk-ack'; transferId: string; receivedBytes: number }
  | { type: 'file-end'; transferId: string }
  | { type: 'file-complete'; transferId: string; receivedBytes: number }
  | { type: 'file-error'; transferId: string; message: string }
  | { type: 'text-share'; id: string; text: string }
  | { type: 'text-share-ack'; id: string }
  | { type: 'session-end'; reason?: 'sender-disconnected' }

type IncomingFile = {
  transferId: string
  name: string
  size: number
  mimeType: string
  storageName: string
  receivedBytes: number
  // Identifies the same source file across sessions; null when the sender cannot provide it.
  transferKey: string | null
  // Bytes already stored from an interrupted earlier attempt.
  resumeFrom: number
}

type PartialTransfer = {
  key: string
  name: string
  size: number
  mimeType: string
  storageName: string
  updatedAt: number
}

type IncomingStorageWriter = {
  write(data: ArrayBuffer): Promise<void>
  close(): Promise<void>
  abort(): Promise<void>
}

type OpfsFileHandleLike = {
  createWritable(): Promise<IncomingStorageWriter>
  getFile(): Promise<File>
}

type OpfsDirectoryHandleLike = {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>
  removeEntry(name: string): Promise<void>
}

type NavigatorWithOpfs = Navigator & {
  storage: StorageManager & {
    getDirectory?: () => Promise<OpfsDirectoryHandleLike>
  }
}

type ReceivedFile = {
  id: string
  name: string
  size: number
  mimeType: string
  storageName: string
}

type TransferResponse = Extract<
  TransferMessage,
  { type: 'file-ready' | 'file-chunk-ack' | 'file-complete' }
>

type PendingTransferAck = {
  resolve: (message: TransferResponse) => void
  reject: (error: Error) => void
  timeoutId: number
}



const SIGNALING_URL = import.meta.env.DEV
  ? `ws://${window.location.hostname}:3001`
  : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`

const CHUNK_SIZE = 64 * 1024
const CHUNKS_PER_ACK = 8

const RTC_CONFIG: RTCConfiguration = {

  // STUN helps browsers discover possible direct routes. The signaling server adds
  // TURN relay credentials when pairing; ICE only uses them if no direct route works.

  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],

}

// Set VITE_FORCE_RELAY=true to verify the TURN server without breaking your network.
const ICE_TRANSPORT_POLICY: RTCIceTransportPolicy =
  import.meta.env.VITE_FORCE_RELAY === 'true' ? 'relay' : 'all'

type SenderRecovery = {
  code: string
  expiresAt: number
  senderStep: SenderStep
}

const SENDER_RECOVERY_KEY = 'nearshare.sender-recovery'
const SENDER_RECOVERY_WINDOW_MS = 120_000
const SENDER_RETRY_DELAY_MS = 1_500

const FILES_DB_NAME = 'nearshare-local-state'
const FILES_DB_VERSION = 1
const FILES_STORE_NAME = 'app-state'
const SELECTED_FILES_KEY = 'sender-selected-files'

type StoredFileRecord = {
  name: string
  type: string
  lastModified: number
  blob: Blob
}

type SharedPayload = {
  files?: File[]
  text?: string
  receivedAt?: number
}

const SHARED_PAYLOAD_KEY = 'pending-share-payload'
const RECEIVED_FILES_KEY = 'nearshare.received-files'
const PARTIAL_TRANSFERS_KEY = 'nearshare.partial-transfers'
const PARTIAL_TRANSFER_TTL_MS = 24 * 60 * 60_000
// OPFS writes are only committed when a writable is closed, so data is stored in
// segments that become durable as each one is closed. An abrupt browser close
// loses at most the current segment.
const OPFS_SEGMENT_BYTES = 8 * 1024 * 1024

type DiagnosticLogLevel = 'debug' | 'info' | 'warn' | 'error'
type DiagnosticLogAttributes = Record<string, string | number | boolean | null>

function captureDiagnosticLog(
  body: string,
  level: DiagnosticLogLevel = 'info',
  attributes: DiagnosticLogAttributes = {},
) {
  posthog.captureLog({
    body,
    level,
    attributes: { app: 'nearshare', ...attributes },
  })
}

function readSenderRecovery(): SenderRecovery | null {
  try {
    const raw = window.localStorage.getItem(SENDER_RECOVERY_KEY)
    if (!raw) return null

    const parsed = JSON.parse(raw) as Partial<SenderRecovery>
    if (
      typeof parsed.code !== 'string' ||
      !/^\d{6}$/.test(parsed.code) ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt <= Date.now()
    ) {
      window.localStorage.removeItem(SENDER_RECOVERY_KEY)
      void clearPersistedFiles()
      return null
    }

    return {
      code: parsed.code,
      expiresAt: parsed.expiresAt,
      senderStep: parsed.senderStep === 'success' ? 'success' : 'files',
    }
  } catch {
    return null
  }
}

function saveSenderRecovery(code: string, senderStep: SenderStep, refreshWindow = false) {
  try {
    const current = readSenderRecovery()
    const expiresAt =
      !refreshWindow && current?.code === code
        ? current.expiresAt
        : Date.now() + SENDER_RECOVERY_WINDOW_MS

    window.localStorage.setItem(
      SENDER_RECOVERY_KEY,
      JSON.stringify({ code, expiresAt, senderStep }),
    )
  } catch {
    // Recovery is best-effort when browser storage is unavailable.
  }
}

function clearSenderRecovery() {
  try {
    window.localStorage.removeItem(SENDER_RECOVERY_KEY)
  } catch {
    // Ignore unavailable browser storage.
  }
}

function openFilesDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB is unavailable'))
      return
    }

    const request = window.indexedDB.open(FILES_DB_NAME, FILES_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(FILES_STORE_NAME)) {
        db.createObjectStore(FILES_STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Could not open local file storage'))
  })
}

async function persistSelectedFiles(files: File[]): Promise<void> {
  const db = await openFilesDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(FILES_STORE_NAME, 'readwrite')
      const records: StoredFileRecord[] = files.map((file) => ({
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
        blob: file,
      }))
      transaction.objectStore(FILES_STORE_NAME).put(records, SELECTED_FILES_KEY)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save selected files'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Saving selected files was aborted'))
    })
  } finally {
    db.close()
  }
}

async function restoreSelectedFiles(): Promise<File[]> {
  const db = await openFilesDatabase()
  try {
    return await new Promise<File[]>((resolve, reject) => {
      const transaction = db.transaction(FILES_STORE_NAME, 'readonly')
      const request = transaction.objectStore(FILES_STORE_NAME).get(SELECTED_FILES_KEY)
      request.onsuccess = () => {
        const records = request.result as StoredFileRecord[] | undefined
        resolve(
          (records ?? []).map(
            (record) =>
              new File([record.blob], record.name, {
                type: record.type,
                lastModified: record.lastModified,
              }),
          ),
        )
      }
      request.onerror = () => reject(request.error ?? new Error('Could not restore selected files'))
    })
  } finally {
    db.close()
  }
}

async function consumeSharedPayload(): Promise<SharedPayload | null> {
  const db = await openFilesDatabase()
  try {
    return await new Promise<SharedPayload | null>((resolve, reject) => {
      const transaction = db.transaction(FILES_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(FILES_STORE_NAME)
      const request = store.get(SHARED_PAYLOAD_KEY)
      let payload: SharedPayload | null = null
      request.onsuccess = () => {
        payload = (request.result as SharedPayload | undefined) ?? null
        if (payload) store.delete(SHARED_PAYLOAD_KEY)
      }
      request.onerror = () => reject(request.error ?? new Error('Could not read shared content'))
      transaction.oncomplete = () => resolve(payload)
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not consume shared content'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Reading shared content was aborted'))
    })
  } finally {
    db.close()
  }
}

async function clearPersistedFiles(): Promise<void> {
  try {
    const db = await openFilesDatabase()
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(FILES_STORE_NAME, 'readwrite')
        transaction.objectStore(FILES_STORE_NAME).delete(SELECTED_FILES_KEY)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error ?? new Error('Could not clear local file storage'))
        transaction.onabort = () => reject(transaction.error ?? new Error('Clearing local file storage was aborted'))
      })
    } finally {
      db.close()
    }
  } catch {
    // Ignore unavailable or blocked local storage.
  }
}


async function getOpfsRoot(): Promise<OpfsDirectoryHandleLike> {
  const storage = (navigator as NavigatorWithOpfs).storage
  if (typeof storage?.getDirectory !== 'function') {
    throw new Error('This browser does not support OPFS.')
  }
  return storage.getDirectory()
}

function getOpfsSegmentName(baseName: string, index: number): string {
  return `${baseName}.${String(index).padStart(6, '0')}`
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError'
}

// Counts the committed, contiguous OPFS segments of a partially stored file.
async function getOpfsSegmentState(
  root: OpfsDirectoryHandleLike,
  baseName: string,
): Promise<{ bytes: number; segments: number }> {
  let bytes = 0
  let segments = 0
  for (;;) {
    try {
      const file = await (await root.getFileHandle(getOpfsSegmentName(baseName, segments))).getFile()
      // An empty segment was created but never committed.
      if (file.size === 0) break
      bytes += file.size
      segments += 1
    } catch (err) {
      if (isNotFoundError(err)) break
      throw err
    }
  }
  return { bytes, segments }
}

function idbChunkRange(prefix: string): IDBKeyRange {
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`)
}

async function getIdbChunkState(prefix: string): Promise<{ bytes: number; chunks: number }> {
  const db = await openFilesDatabase()
  try {
    const blobs = await new Promise<Blob[]>((resolve, reject) => {
      const request = db
        .transaction(FILES_STORE_NAME, 'readonly')
        .objectStore(FILES_STORE_NAME)
        .getAll(idbChunkRange(prefix))
      request.onsuccess = () => resolve(request.result as Blob[])
      request.onerror = () => reject(request.error ?? new Error('Could not read stored file chunks'))
    })
    return { bytes: blobs.reduce((total, blob) => total + blob.size, 0), chunks: blobs.length }
  } finally {
    db.close()
  }
}

// Returns how many contiguous bytes of an interrupted transfer are safely stored.
async function getStoredPartialBytes(storageName: string): Promise<number> {
  if (storageName.startsWith('opfs-seg:')) {
    const root = await getOpfsRoot()
    return (await getOpfsSegmentState(root, storageName.slice('opfs-seg:'.length))).bytes
  }
  if (storageName.startsWith('idb:')) {
    return (await getIdbChunkState(`${storageName}:`)).bytes
  }
  return 0
}

async function createOpfsSegmentWriter(
  root: OpfsDirectoryHandleLike,
  baseName: string,
  startIndex: number,
): Promise<IncomingStorageWriter> {
  let index = startIndex
  let current: IncomingStorageWriter | null = null
  let segmentBytes = 0
  let closed = false
  let queue: Promise<unknown> = Promise.resolve()

  // Serialize operations so closing for a pause never overlaps a segment rotation.
  const enqueue = <T,>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation)
    queue = result.catch(() => undefined)
    return result
  }

  const openSegment = async () => {
    const handle = await root.getFileHandle(getOpfsSegmentName(baseName, index), { create: true })
    current = await handle.createWritable()
    segmentBytes = 0
  }

  const commitSegment = async () => {
    const segment = current
    if (!segment) return
    current = null
    await segment.close()
    index += 1
  }

  await openSegment()

  return {
    write: (data) => enqueue(async () => {
      if (closed) throw new Error('Temporary file storage is already closed.')
      if (!current) await openSegment()
      await current!.write(data)
      segmentBytes += data.byteLength
      if (segmentBytes >= OPFS_SEGMENT_BYTES) await commitSegment()
    }),
    close: () => enqueue(async () => {
      if (closed) return
      closed = true
      await commitSegment()
    }),
    abort: () => enqueue(async () => {
      if (closed) return
      closed = true
      const segment = current
      current = null
      await segment?.abort()
    }),
  }
}

async function createIdbChunkWriter(
  baseName: string,
  startIndex: number,
): Promise<IncomingStorageWriter> {
  const db = await openFilesDatabase()
  const prefix = `idb:${baseName}:`
  let chunkIndex = startIndex
  let closed = false
  const removeChunks = async () => {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE_NAME, 'readwrite')
      const store = tx.objectStore(FILES_STORE_NAME)
      const request = store.getAllKeys(idbChunkRange(prefix))
      request.onsuccess = () => request.result.forEach((key) => store.delete(key))
      request.onerror = () => reject(request.error ?? new Error('Could not locate temporary file chunks'))
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Could not remove temporary file chunks'))
      tx.onabort = () => reject(tx.error ?? new Error('Removing temporary file chunks was aborted'))
    })
  }
  return {
    write: async (data) => {
      if (closed) throw new Error('Temporary file storage is already closed.')
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(FILES_STORE_NAME, 'readwrite')
        tx.objectStore(FILES_STORE_NAME).put(
          new Blob([data]),
          `${prefix}${String(chunkIndex++).padStart(10, '0')}`,
        )
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('Could not store a file chunk in IndexedDB'))
        tx.onabort = () => reject(tx.error ?? new Error('Storing a file chunk was aborted'))
      })
    },
    close: async () => {
      if (closed) return
      closed = true
      db.close()
    },
    abort: async () => {
      if (closed) return
      closed = true
      try { await removeChunks() } finally { db.close() }
    },
  }
}

// `storageName` is a new unprefixed name, or, when `resume` is true, the prefixed
// name of an interrupted transfer whose stored data should be appended to.
async function createIncomingStorageWriter(
  storageName: string,
  resume = false,
): Promise<{ storageName: string; writer: IncomingStorageWriter }> {
  if (resume) {
    if (storageName.startsWith('opfs-seg:')) {
      const baseName = storageName.slice('opfs-seg:'.length)
      const root = await getOpfsRoot()
      const { segments } = await getOpfsSegmentState(root, baseName)
      return { storageName, writer: await createOpfsSegmentWriter(root, baseName, segments) }
    }
    if (storageName.startsWith('idb:')) {
      const { chunks } = await getIdbChunkState(`${storageName}:`)
      return { storageName, writer: await createIdbChunkWriter(storageName.slice('idb:'.length), chunks) }
    }
    throw new Error('The partially received file can no longer be resumed.')
  }

  let opfsRoot: OpfsDirectoryHandleLike | null = null
  try {
    opfsRoot = await getOpfsRoot()
    return {
      storageName: `opfs-seg:${storageName}`,
      writer: await createOpfsSegmentWriter(opfsRoot, storageName, 0),
    }
  } catch {
    // Remove a partially-created OPFS entry before falling back to IndexedDB.
    if (opfsRoot) await opfsRoot.removeEntry(getOpfsSegmentName(storageName, 0)).catch(() => undefined)
    // Fall back to chunked IndexedDB storage on browsers without usable OPFS.
    return { storageName: `idb:${storageName}`, writer: await createIdbChunkWriter(storageName, 0) }
  }
}

function readPartialTransfers(): PartialTransfer[] {
  try {
    const raw = window.localStorage.getItem(PARTIAL_TRANSFERS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is PartialTransfer =>
      Boolean(item) &&
      typeof item.key === 'string' &&
      typeof item.name === 'string' &&
      typeof item.size === 'number' &&
      typeof item.mimeType === 'string' &&
      typeof item.storageName === 'string' &&
      typeof item.updatedAt === 'number',
    )
  } catch {
    return []
  }
}

function writePartialTransfers(transfers: PartialTransfer[]) {
  try {
    window.localStorage.setItem(PARTIAL_TRANSFERS_KEY, JSON.stringify(transfers))
  } catch {
    // Resuming is best-effort when browser storage is unavailable.
  }
}

function getPartialTransferKey(name: string, size: number, lastModified: number): string {
  return JSON.stringify([name, size, lastModified])
}

function savePartialTransfer(transfer: PartialTransfer) {
  writePartialTransfers([
    ...readPartialTransfers().filter((item) => item.key !== transfer.key),
    transfer,
  ])
}

function touchPartialTransfer(storageName: string) {
  writePartialTransfers(
    readPartialTransfers().map((item) =>
      item.storageName === storageName ? { ...item, updatedAt: Date.now() } : item,
    ),
  )
}

function removePartialTransfer(storageName: string) {
  writePartialTransfers(readPartialTransfers().filter((item) => item.storageName !== storageName))
}

function findPartialTransfer(key: string): PartialTransfer | null {
  return (
    readPartialTransfers().find(
      (item) => item.key === key && Date.now() - item.updatedAt < PARTIAL_TRANSFER_TTL_MS,
    ) ?? null
  )
}

async function purgeExpiredPartialTransfers(): Promise<void> {
  const expired = readPartialTransfers().filter(
    (item) => Date.now() - item.updatedAt >= PARTIAL_TRANSFER_TTL_MS,
  )
  await Promise.allSettled(expired.map((item) => deleteStoredIncomingFile(item.storageName)))
}

async function deleteStoredIncomingFile(storageName: string): Promise<void> {
  await deleteStoredBytes(storageName)
  removePartialTransfer(storageName)
}

async function deleteStoredBytes(storageName: string): Promise<void> {
  if (storageName.startsWith('opfs-seg:')) {
    const root = await getOpfsRoot()
    const baseName = storageName.slice('opfs-seg:'.length)
    for (let index = 0; ; index += 1) {
      try {
        await root.removeEntry(getOpfsSegmentName(baseName, index))
      } catch (err) {
        if (isNotFoundError(err)) return
        throw err
      }
    }
  }
  if (storageName.startsWith('idb:')) {
    const db = await openFilesDatabase()
    try {
      const prefix = `${storageName}:`
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(FILES_STORE_NAME, 'readwrite')
        const store = tx.objectStore(FILES_STORE_NAME)
        const request = store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`))
        request.onsuccess = () => request.result.forEach((key) => store.delete(key))
        request.onerror = () => reject(request.error ?? new Error('Could not locate stored file chunks'))
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('Could not remove stored file chunks'))
        tx.onabort = () => reject(tx.error ?? new Error('Removing stored file chunks was aborted'))
      })
    } finally {
      db.close()
    }
    return
  }
  const root = await getOpfsRoot()
  await root.removeEntry(storageName.startsWith('opfs:') ? storageName.slice(5) : storageName)
}

async function getStoredIncomingFile(storageName: string, name: string, mimeType: string): Promise<File> {
  if (storageName.startsWith('opfs-seg:')) {
    const root = await getOpfsRoot()
    const baseName = storageName.slice('opfs-seg:'.length)
    const parts: Blob[] = []
    for (let index = 0; ; index += 1) {
      try {
        parts.push(await (await root.getFileHandle(getOpfsSegmentName(baseName, index))).getFile())
      } catch (err) {
        if (isNotFoundError(err)) break
        throw err
      }
    }
    return new File(parts, name, { type: mimeType })
  }
  if (storageName.startsWith('idb:')) {
    const db = await openFilesDatabase()
    try {
      const prefix = `${storageName}:`
      const chunks = await new Promise<Blob[]>((resolve, reject) => {
        const tx = db.transaction(FILES_STORE_NAME, 'readonly')
        const request = tx.objectStore(FILES_STORE_NAME).getAll(
          IDBKeyRange.bound(prefix, `${prefix}\uffff`),
        )
        request.onsuccess = () => resolve(request.result as Blob[])
        request.onerror = () => reject(request.error ?? new Error('Could not read stored file chunks'))
      })
      return new File(chunks, name, { type: mimeType })
    } finally {
      db.close()
    }
  }
  const root = await getOpfsRoot()
  const actualName = storageName.startsWith('opfs:') ? storageName.slice(5) : storageName
  const handle = await root.getFileHandle(actualName)
  const file = await handle.getFile()
  return new File([file], name, { type: mimeType })
}

function readReceivedFiles(): ReceivedFile[] {
  try {
    const raw = window.localStorage.getItem(RECEIVED_FILES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is ReceivedFile =>
      Boolean(item) &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.size === 'number' &&
      typeof item.mimeType === 'string' &&
      typeof item.storageName === 'string',
    )
  } catch {
    return []
  }
}

function App() {
  const [initialRecovery] = useState<SenderRecovery | null>(() => readSenderRecovery())

  const [screen, setScreen] = useState<Screen>(() => initialRecovery ? 'send' : 'home')
  const [homeView, setHomeView] = useState<'landing' | 'roles'>('landing')

  const [files, setFiles] = useState<File[]>([])
  const [senderStep, setSenderStep] = useState<SenderStep>(() => initialRecovery?.senderStep ?? 'connect')
  const [sentFiles, setSentFiles] = useState<SentFile[]>([])
  const [shareMode, setShareMode] = useState<ShareMode>('files')
  const [textToSend, setTextToSend] = useState('')
  const [sentText, setSentText] = useState('')
  const [senderContentType, setSenderContentType] = useState<ShareMode>('files')
  const [isSending, setIsSending] = useState(false)

  const [pairingCode, setPairingCode] = useState('')
  const [codeExpiresAt, setCodeExpiresAt] = useState<number | null>(null)
  const [codeSecondsLeft, setCodeSecondsLeft] = useState(0)

  const [enteredCode, setEnteredCode] = useState(() => initialRecovery?.code ?? '')

  const [connectionStatus, setConnectionStatus] = useState(initialRecovery ? 'Reconnecting...' : 'Ready to connect')

  const [pairingStatus, setPairingStatus] = useState(initialRecovery ? 'Restoring your previous connection...' : '')

  const [error, setError] = useState('')
  const [sharedContentNotice, setSharedContentNotice] = useState('')

  const [peerJoined, setPeerJoined] = useState(false)

  const [dataChannelReady, setDataChannelReady] = useState(false)

  const [isRelayed, setIsRelayed] = useState(false)

  const [senderTemporarilyDisconnected, setSenderTemporarilyDisconnected] =
    useState(false)

  const [transferStatus, setTransferStatus] = useState('')

  const [transferProgress, setTransferProgress] = useState(0)

  const [receivedFiles, setReceivedFiles] = useState<ReceivedFile[]>(() => readReceivedFiles())
  const [pendingIncomingFile, setPendingIncomingFile] = useState<IncomingFile | null>(null)
  const [receivedTexts, setReceivedTexts] = useState<ReceivedText[]>([])
  const [copiedTextId, setCopiedTextId] = useState<string | null>(null)



  const fileInputRef = useRef<HTMLInputElement>(null)

  const socketRef = useRef<WebSocket | null>(null)

  const filePickerOpenRef = useRef(false)

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null)

  const dataChannelRef = useRef<RTCDataChannel | null>(null)

  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([])

  const relayServersRef = useRef<RTCIceServer[]>([])

  const incomingFileRef = useRef<IncomingFile | null>(null)
  const incomingWriterRef = useRef<IncomingStorageWriter | null>(null)

  const transferBusyRef = useRef(false)
  const activeSenderCodeRef = useRef(initialRecovery?.code ?? '')
  const pairingSessionIdRef = useRef<string | null>(null)
  const sessionActiveRef = useRef(Boolean(initialRecovery))
  const intentionalDisconnectRef = useRef(false)
  const recoveryAttemptRef = useRef(false)
  const recoveryStartedRef = useRef(false)
  const shareImportStartedRef = useRef(false)
  const retryTimerRef = useRef<number | null>(null)
  const channelErrorTimerRef = useRef<number | null>(null)
  const pendingTextAcksRef = useRef<Map<string, PendingTextAck>>(new Map())
  const pendingTransferAcksRef = useRef<Map<string, PendingTransferAck>>(new Map())
  const textMessageCounterRef = useRef(0)
  const screenRef = useRef(screen)
  const senderStepRef = useRef(senderStep)
  screenRef.current = screen
  senderStepRef.current = senderStep

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [screen, homeView, senderStep])

  useEffect(() => {
    try {
      window.localStorage.setItem(RECEIVED_FILES_KEY, JSON.stringify(receivedFiles))
    } catch {
      // OPFS remains the source of file data; metadata persistence is best-effort.
    }
  }, [receivedFiles])

  useEffect(() => {
    void purgeExpiredPartialTransfers()
  }, [])

  const logStep = (
    body: string,
    level: DiagnosticLogLevel = 'info',
    attributes: DiagnosticLogAttributes = {},
  ) => {
    captureDiagnosticLog(body, level, {
      screen: screenRef.current,
      sender_step: senderStepRef.current,
      pairing_session_id: pairingSessionIdRef.current ?? '',
      ...attributes,
    })
  }

  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      logStep('application.window_error', 'error', {
        error_message: event.message.slice(0, 250),
        source_file: event.filename ? event.filename.split('/').pop() ?? '' : '',
        line: event.lineno,
        column: event.colno,
      })
      posthog.captureException(event, {
        source: 'application',
        screen: screenRef.current,
      })
    }

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      logStep('application.unhandled_rejection', 'error', {
        rejection_type: event.reason instanceof Error ? event.reason.name : typeof event.reason,
        error_message: getErrorMessage(event.reason, 'Unhandled promise rejection').slice(0, 250),
      })
      posthog.captureException(event, {
        source: 'application',
        screen: screenRef.current,
      })
    }

    window.addEventListener('error', handleError)
    window.addEventListener('unhandledrejection', handleUnhandledRejection)

    return () => {
      window.removeEventListener('error', handleError)
      window.removeEventListener('unhandledrejection', handleUnhandledRejection)
    }
  }, [])

  useEffect(() => {
    const handleWindowFocus = () => {
      if (!filePickerOpenRef.current) return

      // Allow the browser to finish returning from the native picker.
      window.setTimeout(() => {
        markFilePickerClosed()
      }, 300)
    }

    window.addEventListener('focus', handleWindowFocus)

    return () => {
      window.removeEventListener('focus', handleWindowFocus)
    }
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.has('share-error')) {
      posthog.captureException(new Error('NearShare could not import the shared content. Please try sharing it again.'), {
        source: 'pwa_share_target',
      })
      setError('NearShare could not import the shared content. Please try sharing it again.')
      window.history.replaceState({}, '', window.location.pathname)
      return
    }
    if (!params.has('shared') || shareImportStartedRef.current) return
    shareImportStartedRef.current = true
    logStep('pwa_share_target.import_started')

    void consumeSharedPayload()
      .then((payload) => {
        if (!payload) {
          logStep('pwa_share_target.payload_missing', 'warn')
          return
        }
        const sharedFiles = Array.isArray(payload.files) ? payload.files : []
        const sharedText = typeof payload.text === 'string' ? payload.text : ''
        logStep('pwa_share_target.payload_loaded', 'debug', {
          files_count: sharedFiles.length,
          includes_text: Boolean(sharedText.trim()),
          text_length: sharedText.length,
        })
        if (sharedFiles.length === 0 && !sharedText.trim()) {
          logStep('pwa_share_target.payload_empty', 'warn')
          return
        }
        track('pwa_share_received', {
          files_count: sharedFiles.length,
          includes_text: Boolean(sharedText.trim()),
          source: 'pwa_share_target',
        })

        if (sharedFiles.length > 0) {
          setFiles((currentFiles) => {
            const merged = [...currentFiles]
            for (const sharedFile of sharedFiles) {
              if (!merged.some((file) => file.name === sharedFile.name && file.size === sharedFile.size && file.lastModified === sharedFile.lastModified)) {
                merged.push(sharedFile)
              }
            }
            void persistSelectedFiles(merged).catch(() => {
              // Shared files remain available in React state for this page load.
            })
            return merged
          })
        }
        if (sharedText) setTextToSend(sharedText.slice(0, 100000))
        setShareMode(sharedFiles.length > 0 ? 'files' : 'text')
        if (!initialRecovery) {
          setScreen('send')
          setSenderStep('connect')
        }
        setSharedContentNotice(
          sharedFiles.length > 0 && sharedText
            ? `${sharedFiles.length} shared file(s) and text are ready. Connect to a device, review them, then send.`
            : sharedFiles.length > 0
              ? `${sharedFiles.length} shared file(s) are ready. Connect to a device, review them, then send.`
              : 'Shared text is ready. Connect to a device, review it, then send.',
        )
      })
      .catch((err) => {
        logStep('pwa_share_target.import_failed', 'error', {
          error_message: getErrorMessage(err, 'Could not load shared content').slice(0, 250),
        })
        setError('Could not load the content shared with NearShare. Please try again.')
        posthog.captureException(new Error('Could not load the content shared with NearShare'), {
          source: 'pwa_share_target',
          status: 'failed',
          message: 'Could not load the content shared with NearShare. Please try again.',
        })
      })
      .finally(() => {
        window.history.replaceState({}, '', window.location.pathname)
      })

  }, [])

  useEffect(() => {
    if (!initialRecovery || recoveryStartedRef.current) return
    recoveryStartedRef.current = true
    logStep('sender_recovery.started', 'info', {
      saved_sender_step: initialRecovery.senderStep,
      recovery_remaining_ms: Math.max(0, initialRecovery.expiresAt - Date.now()),
    })

    if (initialRecovery.expiresAt <= Date.now()) {
      logStep('sender_recovery.expired', 'warn')
      clearSenderRecovery()
      sessionActiveRef.current = false
      activeSenderCodeRef.current = ''
      setSenderStep('connect')
      setError('The previous connection recovery period expired. Ask the receiving device for a new pairing code.')
      return
    }

    intentionalDisconnectRef.current = false
    recoveryAttemptRef.current = true
    activeSenderCodeRef.current = initialRecovery.code
    sessionActiveRef.current = true
    setPairingStatus('Restoring your previous connection...')
    setConnectionStatus('Reconnecting...')

    void restoreSelectedFiles()
      .then((restoredFiles) => {
        logStep('sender_recovery.files_restored', 'info', { files_count: restoredFiles.length })
        setFiles((currentFiles) => {
          const mergedFiles = [...restoredFiles]
          for (const currentFile of currentFiles) {
            const alreadyRestored = mergedFiles.some(
              (file) =>
                file.name === currentFile.name &&
                file.size === currentFile.size &&
                file.lastModified === currentFile.lastModified,
            )
            if (!alreadyRestored) mergedFiles.push(currentFile)
          }
          void persistSelectedFiles(mergedFiles).catch(() => {
            // Restored files remain available for this page load even if persistence is unavailable.
          })
          return mergedFiles
        })
      })
      .catch(() => {
        setError('Your connection is being restored, but the browser could not restore the previously selected files. Please select them again.')
      })

    startSenderSocket(initialRecovery.code, true)
  }, [])

  useEffect(() => {
    const markSenderForRecovery = () => {
      const code = activeSenderCodeRef.current
      if (
        screenRef.current === 'send' &&
        senderStepRef.current !== 'success' &&
        sessionActiveRef.current &&
        !intentionalDisconnectRef.current &&
        /^\d{6}$/.test(code)
      ) {
        saveSenderRecovery(code, senderStepRef.current === 'connect' ? 'connect' : 'files', true)
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        markSenderForRecovery()
        return
      }

      if (document.visibilityState === 'visible') {
        const recovery = readSenderRecovery()
        if (
          recovery &&
          screenRef.current === 'send' &&
          !intentionalDisconnectRef.current
        ) {
          recoverSenderConnection(recovery.code)
        }
      }
    }

    const handlePageShow = () => {
      const recovery = readSenderRecovery()
      if (
        recovery &&
        screenRef.current === 'send' &&
        !intentionalDisconnectRef.current
      ) {
        recoverSenderConnection(recovery.code)
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', markSenderForRecovery)
    window.addEventListener('pageshow', handlePageShow)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pagehide', markSenderForRecovery)
      window.removeEventListener('pageshow', handlePageShow)
    }
  }, [])

  // The pairing code expires while waiting for the first device to join.
  // Once paired, this timer stops; the active session remains open until disconnect.
  useEffect(() => {
    if (screen !== 'receive' || codeExpiresAt === null || peerJoined) return

    const expireIfNeeded = () => {
      const secondsRemaining = Math.ceil((codeExpiresAt - Date.now()) / 1000)
      setCodeSecondsLeft(Math.max(0, secondsRemaining))
      if (secondsRemaining > 0) return

      // Closing the receiver socket notifies the server that this waiting session ended.
      const socket = socketRef.current
      socketRef.current = null
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close()
      }

      closePeerConnection()
      setPairingCode('')
      setCodeExpiresAt(null)
      setPairingStatus('This pairing code has expired. Return home and start a new receiving session.')
      setConnectionStatus('Code expired')
    }

    expireIfNeeded()
    const intervalId = window.setInterval(expireIfNeeded, 1000)
    return () => window.clearInterval(intervalId)
  }, [screen, codeExpiresAt, peerJoined])

  useEffect(() => {
    if (screen === 'send' && dataChannelReady && senderStep === 'connect') {
      setSenderStep('files')
      setError('')
    }
  }, [screen, dataChannelReady, senderStep])

  useEffect(() => {

    if (screen !== 'receive') return



    setPairingCode('')
    setCodeExpiresAt(null)
    setCodeSecondsLeft(0)

    setPairingStatus('Connecting to signaling server...')

    setConnectionStatus('Connecting...')

    setError('')

    setPeerJoined(false)

    setDataChannelReady(false)

    setTransferStatus('')

    setTransferProgress(0)
    setReceivedTexts([])
    setCopiedTextId(null)

    // A new receiving session must not show files from earlier sessions.
    const staleFiles = readReceivedFiles()
    setReceivedFiles([])
    void Promise.allSettled(staleFiles.map((file) => deleteStoredIncomingFile(file.storageName)))



    logStep('receiver.websocket.connect_started')
    const socket = new WebSocket(SIGNALING_URL)

    socketRef.current = socket



    socket.onopen = () => {
      logStep('receiver.websocket.open')

      setConnectionStatus('Waiting for device')

      setPairingStatus('Creating your pairing code...')

      socket.send(JSON.stringify({ type: 'create-session' }))

    }



    socket.onmessage = (event) => {

      void handleServerMessage(event.data)

    }



    socket.onerror = () => {
      logStep('receiver.websocket.error', 'error')
      posthog.captureException('Could not connect to the signaling server', {
        source: 'webrtc',
        action: 'connection_establishment',
      })

      setError('Could not connect to the signaling server.')

      setConnectionStatus('Connection failed')

      setPairingStatus('')

    }



    socket.onclose = () => {
      logStep('receiver.websocket.closed', 'warn')

      if (socketRef.current === socket) {

        socketRef.current = null

        setConnectionStatus('Disconnected')

      }

    }



    return () => {

      socket.onopen = null

      socket.onmessage = null

      socket.onerror = null

      socket.onclose = null

      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {

        socket.close()

      }

      if (socketRef.current === socket) socketRef.current = null

      closePeerConnection()

    }

    // Screen changes intentionally create/tear down the receiving session.

    // eslint-disable-next-line react-hooks/exhaustive-deps

  }, [screen])



  function sendSignalingMessage(message: Record<string, unknown>) {

    const socket = socketRef.current

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      logStep('signaling.send_skipped_socket_not_open', 'warn', {
        message_type: String(message.type ?? 'unknown'),
        socket_state: socket?.readyState ?? 'missing',
      })
      setError('The signaling connection is not available. Reconnect and try again.')

      return

    }

    logStep('signaling.message.sent', 'debug', { message_type: String(message.type ?? 'unknown') })
    socket.send(JSON.stringify(message))

  }



  function clearChannelErrorTimer() {
    if (channelErrorTimerRef.current !== null) {
      window.clearTimeout(channelErrorTimerRef.current)
      channelErrorTimerRef.current = null
    }
  }


  function clearPendingTextAcks(reason: string) {
    for (const [id, pending] of pendingTextAcksRef.current) {
      window.clearTimeout(pending.timeoutId)
      pending.reject(new Error(reason))
      pendingTextAcksRef.current.delete(id)
    }
  }

  function clearPendingTransferAcks(reason: string) {
    for (const [key, pending] of pendingTransferAcksRef.current) {
      window.clearTimeout(pending.timeoutId)
      pending.reject(new Error(reason))
      pendingTransferAcksRef.current.delete(key)
    }
  }

  // Stops the current receive without deleting stored data, so the transfer can
  // be resumed when the sender reconnects.
  function releaseIncomingTransfer() {
    const writer = incomingWriterRef.current
    const incoming = incomingFileRef.current
    incomingWriterRef.current = null
    incomingFileRef.current = null
    setPendingIncomingFile(null)

    if (!incoming || !writer) return
    if (!incoming.transferKey) {
      void writer.abort().catch(() => undefined).then(() => deleteStoredIncomingFile(incoming.storageName)).catch(() => undefined)
      return
    }
    void writer.close().then(() => touchPartialTransfer(incoming.storageName)).catch(() => undefined)
  }

  function abortIncomingWriter() {
    const writer = incomingWriterRef.current
    const incoming = incomingFileRef.current
    incomingWriterRef.current = null
    incomingFileRef.current = null
    setPendingIncomingFile(null)

    const removePartialFile = async () => {
      if (!incoming) return
      try {
        await deleteStoredIncomingFile(incoming.storageName)
      } catch {
        // The partial entry may not have been created yet.
      }
    }

    if (writer) {
      void writer.abort().catch(() => undefined).then(removePartialFile)
    } else {
      void removePartialFile()
    }
  }

  function closePeerConnection() {

    clearPendingTextAcks('The connection closed before the receiving device confirmed the text.')
    clearPendingTransferAcks('The connection closed before the file transfer was confirmed.')
    releaseIncomingTransfer()
    clearChannelErrorTimer()

    const channel = dataChannelRef.current
    dataChannelRef.current = null
    if (channel) {
      // Detach callbacks before a deliberate local close. Closing a data
      // channel is a normal part of disconnecting, not a transfer failure.
      channel.onopen = null
      channel.onclose = null
      channel.onerror = null
      channel.onmessage = null
      channel.close()
    }

    peerConnectionRef.current?.close()

    peerConnectionRef.current = null

    pendingCandidatesRef.current = []

    setDataChannelReady(false)

  }



  function setupDataChannel(channel: RTCDataChannel) {

    dataChannelRef.current = channel

    channel.binaryType = 'arraybuffer'



    channel.onopen = () => {
      logStep('webrtc.data_channel.open')
      track('device_connected', {
        role: screenRef.current,
        pairing_session_id: pairingSessionIdRef.current,
      })
      clearChannelErrorTimer()
      setDataChannelReady(true)

      setIsRelayed(false)

      setConnectionStatus('Connection ready')

      setPairingStatus('Secure connection established.')

      setError('')

      const pc = peerConnectionRef.current
      if (pc) {
        // ICE can still move to a better route after the channel opens.
        pc.sctp?.transport.iceTransport.addEventListener('selectedcandidatepairchange', () => {
          void reportConnectionRoute(pc)
        })
        void reportConnectionRoute(pc)
      }

    }



    channel.onclose = () => {
      logStep('webrtc.data_channel.closed', 'warn')

      clearPendingTransferAcks('The connection closed during file transfer.')
      releaseIncomingTransfer()
      clearChannelErrorTimer()
      setDataChannelReady(false)

      // A remote user pressing Disconnect closes the DataChannel normally.
      // The signaling socket will provide the user-facing disconnect status.
      if (screenRef.current === 'receive') {
        setError('')
      }
      setConnectionStatus('Transfer connection closed')

    }



    channel.onerror = () => {
      logStep('webrtc.data_channel.error', 'error')

      // Some browsers emit an RTCDataChannel error as the remote peer is
      // shutting down. Wait briefly for the normal close/disconnect signal
      // before presenting an actual transfer error.
      clearChannelErrorTimer()
      channelErrorTimerRef.current = window.setTimeout(() => {
        channelErrorTimerRef.current = null
        const currentPeer = peerConnectionRef.current
        if (
          dataChannelRef.current !== channel ||
          channel.readyState !== 'open' ||
          !currentPeer ||
          currentPeer.connectionState !== 'connected'
        ) {
          return
        }
        setError('The transfer connection encountered an error.')
      }, 1000)

    }



    let messageQueue = Promise.resolve()
    channel.onmessage = (event: MessageEvent) => {
      // Process incoming binary chunks and control messages in strict channel order.
      messageQueue = messageQueue
        .then(() => handleDataChannelMessage(event.data))
        .catch((err) => {
          logStep('webrtc.data_channel.message_processing_failed', 'error', {
            error_message: getErrorMessage(err, 'Could not process incoming data.').slice(0, 250),
          })
          setError('Could not process incoming transfer data.')
        })
    }

  }



  async function reportConnectionRoute(pc: RTCPeerConnection) {
    try {
      const route = await getConnectionRoute(pc)
      if (!route || peerConnectionRef.current !== pc || dataChannelRef.current?.readyState !== 'open') return

      const relayed = route.type === 'relay'
      setIsRelayed(relayed)
      setPairingStatus(
        relayed
          ? 'Secure connection established through the NearShare relay.'
          : 'Secure direct connection established.',
      )
      logStep('webrtc.connection.route', 'info', { route: route.type, relay_protocol: route.relayProtocol })
      track('connection_route_detected', {
        route: route.type,
        relay_protocol: route.relayProtocol,
        pairing_session_id: pairingSessionIdRef.current,
      })
    } catch (err) {
      logStep('webrtc.connection.route_unavailable', 'warn', {
        error_message: getErrorMessage(err, 'Could not read connection stats.').slice(0, 250),
      })
    }
  }


  function createPeerConnection(): RTCPeerConnection {

    closePeerConnection()

    const pc = new RTCPeerConnection({
      iceServers: [...(RTC_CONFIG.iceServers ?? []), ...relayServersRef.current],
      iceTransportPolicy: ICE_TRANSPORT_POLICY,
    })

    peerConnectionRef.current = pc



    pc.onicecandidate = (event) => {

      if (event.candidate) {

        sendSignalingMessage({

          type: 'webrtc-ice-candidate',

          candidate: event.candidate.toJSON(),

        })

      }

    }



    pc.onconnectionstatechange = () => {
      logStep('webrtc.peer_connection.state_changed', pc.connectionState === 'failed' ? 'error' : 'debug', {
        connection_state: pc.connectionState,
        ice_connection_state: pc.iceConnectionState,
      })

      if (pc.connectionState === 'failed') {

        posthog.captureException('Could not establish a connection', {
          source: 'webrtc',
          action: 'connection_establishment',
          error_code: 'WEBRTC_CONNECTION_FAILED',
        })

        setError('Could not establish a connection. Please check your network settings and try again.')

        setConnectionStatus('Connection failed')

      } else if (pc.connectionState === 'disconnected') {

        setConnectionStatus('Connection interrupted')

      } else if (pc.connectionState === 'connecting') {

        setConnectionStatus('Establishing connection...')

      }

    }



    return pc

  }



  async function createOffer() {
    logStep('webrtc.offer.create_started')

    try {

      const pc = createPeerConnection()

      const channel = pc.createDataChannel('nearshare-files')

      setupDataChannel(channel)

      const offer = await pc.createOffer()

      await pc.setLocalDescription(offer)

      sendSignalingMessage({ type: 'webrtc-offer', offer: pc.localDescription })

      setConnectionStatus('Establishing connection...')

      setPairingStatus('Paired. Establishing connection...')

    } catch (err) {

      posthog.captureException(getErrorMessage(err, 'Could not start the connection.'), {
        source: 'webrtc',
        action: 'connection_establishment',
        error_code: 'WEBRTC_CONNECTION_FAILED'
      })

      setError(getErrorMessage(err, 'Could not start the connection.'))

    }

  }



  async function handleServerMessage(rawMessage: string) {
    let message: ServerMessage

    try {

      message = JSON.parse(rawMessage) as ServerMessage

    } catch {

      setError('Received an invalid response from the server.')

      return

    }



    logStep('signaling.message.received', 'debug', { message_type: message.type })

    switch (message.type) {

      case 'session-created': {
        logStep('receiver.session.created')
        pairingSessionIdRef.current = message.sessionId ?? null

        setPairingCode(message.code ?? '')
        const validitySeconds = Math.max(0, message.expiresInSeconds ?? 300)
        const expiresAt = Date.now() + validitySeconds * 1000
        setCodeExpiresAt(expiresAt)
        setCodeSecondsLeft(validitySeconds)

        setPairingStatus('Share this code with the sending device.')
        setConnectionStatus('Waiting for device')

        break
      }


      case 'session-joined': {
        logStep('sender.session.joined')
        pairingSessionIdRef.current = message.sessionId ?? null

        track('pairing_succeeded', {
          role: 'sender',
          pairing_session_id: pairingSessionIdRef.current,
        })

        sessionActiveRef.current = true
        recoveryAttemptRef.current = false
        clearSenderRecovery()
        relayServersRef.current = message.iceServers ?? []
        setPairingStatus('Joined the session. Waiting for connection...')
        setConnectionStatus('Paired; connecting...')

        break
      }



      case 'peer-joined': {
        logStep('receiver.peer_joined')
        pairingSessionIdRef.current = message.sessionId ?? null

        track('pairing_succeeded', {
          role: 'receiver',
          pairing_session_id: pairingSessionIdRef.current,
        })

        setSenderTemporarilyDisconnected(false)

        setPeerJoined(true)
        setCodeExpiresAt(null)
        setCodeSecondsLeft(0)
        setError('')

        setPairingStatus('Another device has joined. Establishing a connection...')
        setConnectionStatus('Paired; connecting...')

        relayServersRef.current = message.iceServers ?? []
        await createOffer()

        break
      }


      case 'webrtc-offer': {

        if (!message.offer) {

          setError('The other device sent an invalid connection offer.')

          break

        }

        try {

          const pc = createPeerConnection()

          pc.ondatachannel = (event) => setupDataChannel(event.channel)

          await pc.setRemoteDescription(message.offer)

          for (const candidate of pendingCandidatesRef.current) {

            await pc.addIceCandidate(candidate)

          }

          pendingCandidatesRef.current = []

          const answer = await pc.createAnswer()

          await pc.setLocalDescription(answer)

          sendSignalingMessage({ type: 'webrtc-answer', answer: pc.localDescription })

          setConnectionStatus('Establishing connection...')

        } catch (err) {

          posthog.captureException(getErrorMessage(err, 'Could not answer the connection offer.'), {
            source: 'webrtc',
            action: 'connection_establishment',
          })

          setError(getErrorMessage(err, 'Could not answer the connection offer.'))

        }

        break

      }



      case 'webrtc-answer': {

        if (!message.answer) {

          setError('The other device sent an invalid connection answer.')

          break

        }

        try {

          const pc = peerConnectionRef.current

          if (!pc) break

          await pc.setRemoteDescription(message.answer)

          for (const candidate of pendingCandidatesRef.current) {

            await pc.addIceCandidate(candidate)

          }

          pendingCandidatesRef.current = []

        } catch (err) {

          posthog.captureException(getErrorMessage(err, 'Could not apply the connection answer.'), {
            source: 'webrtc',
            action: 'connection_establishment',
            error_code: 'WEBRTC_CONNECTION_FAILED',
          })

          setError(getErrorMessage(err, 'Could not apply the connection answer.'))

        }

        break

      }



      case 'webrtc-ice-candidate': {

        if (!message.candidate) break

        const pc = peerConnectionRef.current

        if (!pc || !pc.remoteDescription) {

          pendingCandidatesRef.current.push(message.candidate)

        } else {

          try {

            await pc.addIceCandidate(message.candidate)

          } catch (err) {
            posthog.captureException(getErrorMessage(err, 'Could not add a network candidate.'), {
              source: 'webrtc',
              action: 'connection_establishment',
              screen: screenRef.current,
              error_code: 'WEBRTC_CONNECTION_FAILED',
              message: getErrorMessage(err, 'Could not add a network candidate.'),
            })

            setError(getErrorMessage(err, 'Could not add a network candidate.'))

          }

        }

        break

      }

      case 'sender-temporarily-disconnected':
        logStep('sender.temporarily_disconnected', 'warn')
        if (screen === 'receive') {
          setSenderTemporarilyDisconnected(true)
          setPeerJoined(false)
          setError('')
          setConnectionStatus('Ready to receive')
          closePeerConnection()
        }
        break

      case 'peer-disconnected':
        logStep('peer.disconnected', 'warn')

        setPeerJoined(false)
        if (screen === 'receive') setError('')

        setPairingStatus(
          screen === 'receive'
            ? 'The sending device disconnected. NearShare will try to reconnect for up to two minutes. Keep this page open.'
            : 'The receiving device disconnected.',
        )

        setConnectionStatus('Waiting for device')

        if (screen === 'send') {
          clearSenderRecovery()
          sessionActiveRef.current = false
          activeSenderCodeRef.current = ''
          setError('The receiving device disconnected. Your completed transfer is safe, but you must connect to a new receiving session before sending more files.')
        }

        closePeerConnection()

        break



      case 'session-ended':
        logStep('session.ended', 'warn', { reason: message.reason ?? 'unspecified' })

        if (screen === 'receive') {
          setSenderTemporarilyDisconnected(false)
          setError('')
        }

        clearSenderRecovery()
        sessionActiveRef.current = false
        activeSenderCodeRef.current = ''
        recoveryAttemptRef.current = false
        if (retryTimerRef.current !== null) {
          window.clearTimeout(retryTimerRef.current)
          retryTimerRef.current = null
        }

        setPeerJoined(false)

        setPairingCode('')

        setPairingStatus(message.reason ?? 'The session ended.')

        setConnectionStatus('Session ended')

        if (screen === 'send') {
          setError('The receiving device ended the session. Your completed transfer is safe, but you must enter a new pairing code to send more files.')
        }

        closePeerConnection()

        break



      case 'error':
        logStep('signaling.server_error', 'error', {
          error_message: (message.message ?? 'Unknown signaling error').slice(0, 250),
        })

        if (recoveryAttemptRef.current && screen === 'send') {
          const serverMessage = message.message ?? 'Could not restore the previous connection.'
          const sessionIsGone = /expired|not found|invalid|ended|no longer active|does not exist|no session|not active/i.test(serverMessage)

          closePeerConnection()

          if (sessionIsGone) {
            clearSenderRecovery()
            sessionActiveRef.current = false
            activeSenderCodeRef.current = ''
            recoveryAttemptRef.current = false
            if (retryTimerRef.current !== null) {
              window.clearTimeout(retryTimerRef.current)
              retryTimerRef.current = null
            }
            setSenderStep('connect')
            setConnectionStatus('Connection failed')
            setPairingStatus('The previous receiving session is no longer available. Ask the receiving device to create a new code.')
            setError(serverMessage)
            posthog.captureException(new Error(serverMessage), {
              source: 'sender_recovery',
              status: sessionIsGone,
              message: serverMessage
            })
          } else {
            setPairingStatus('Temporary connection problem. Trying again...')
            setConnectionStatus('Reconnecting...')
            const failedSocket = socketRef.current
            socketRef.current = null
            if (failedSocket) failedSocket.close()
            scheduleSenderRetry(activeSenderCodeRef.current)
           posthog.captureException(new Error(serverMessage), {
              source: 'sender_recovery',
              status: 'failed',
              message: serverMessage
            })
          }
        } else {
          setError(message.message ?? 'Something went wrong.')
        }

        break



      default:

        break

    }

  }



  function connectToCode() {
    const normalizedCode = enteredCode.trim()

    if (!/^\d{6}$/.test(normalizedCode)) {
      logStep('sender.pairing_code_validation_failed', 'warn', { entered_length: normalizedCode.length })
      setError('Please enter a valid six-digit pairing code.')
      return
    }

    logStep('sender.pairing_code_submitted')
    intentionalDisconnectRef.current = false
    recoveryAttemptRef.current = false
    sessionActiveRef.current = false
    activeSenderCodeRef.current = normalizedCode
    clearSenderRecovery()

    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    setError('')
    setPairingStatus('Connecting to receiving device...')
    setConnectionStatus('Connecting...')
    setPeerJoined(false)
    closePeerConnection()

    track('pairing_code_submitted', {
      role: 'sender',
    })
    startSenderSocket(normalizedCode, false)
  }

  function startSenderSocket(code: string, isRecovery: boolean) {
    logStep('sender.websocket.connect_requested', 'info', { is_recovery: isRecovery })
    if (intentionalDisconnectRef.current) return

    const connectFresh = () => {
      if (intentionalDisconnectRef.current) return

      recoveryAttemptRef.current = isRecovery
      setPairingStatus(
        isRecovery
          ? 'Restoring your previous connection...'
          : 'Connecting to receiving device...',
      )
      setConnectionStatus(isRecovery ? 'Reconnecting...' : 'Connecting...')

      const socket = new WebSocket(SIGNALING_URL)
      socketRef.current = socket

      socket.onopen = () => {
        if (socketRef.current !== socket) return
        logStep('sender.websocket.open', 'debug', { is_recovery: isRecovery })
        logStep('sender.session.join_requested', 'info', { is_recovery: isRecovery })
        socket.send(JSON.stringify({ type: 'join-session', code }))
      }

      socket.onmessage = (event) => {
        void handleServerMessage(event.data)
      }

      socket.onerror = () => {
        logStep('sender.websocket.error', 'error', { is_recovery: isRecovery })
        if (isRecovery) {
          setPairingStatus('Connection interrupted. Trying again...')
          posthog.captureException(new Error('Connection interrupted during recovery'), {
            source: 'sender_recovery',
            status: 'interrupted',
          })
        } else {
          setError('Could not connect to the signaling server.')
          setConnectionStatus('Connection failed')
          posthog.captureException(new Error('Connection interrupted'), {
            source: 'sender_recovery',
            status: 'interrupted',
            message: 'Could not connect to the signaling server.',
          })
        }
      }

      socket.onclose = () => {
        if (socketRef.current !== socket) return
        logStep('sender.websocket.closed', 'warn', { is_recovery: isRecovery })

        socketRef.current = null
        setConnectionStatus('Disconnected')

        if (
          sessionActiveRef.current &&
          senderStepRef.current !== 'success' &&
          !intentionalDisconnectRef.current &&
          activeSenderCodeRef.current === code
        ) {
          saveSenderRecovery(code, senderStepRef.current === 'connect' ? 'connect' : 'files')
          scheduleSenderRetry(code)
        }
      }
    }

    const previousSocket = socketRef.current
    if (previousSocket && previousSocket.readyState !== WebSocket.CLOSED) {
      socketRef.current = null
      previousSocket.onopen = null
      previousSocket.onmessage = null
      previousSocket.onerror = null
      previousSocket.onclose = () => connectFresh()
      previousSocket.close()
      return
    }

    connectFresh()
  }

  function scheduleSenderRetry(code: string) {
    if (intentionalDisconnectRef.current || retryTimerRef.current !== null) return
    logStep('sender.recovery.retry_scheduled', 'warn')

    const recovery = readSenderRecovery()
    if (!recovery || recovery.code !== code || recovery.expiresAt <= Date.now()) {
      clearSenderRecovery()
      sessionActiveRef.current = false
      activeSenderCodeRef.current = ''
      setSenderStep('connect')
      setConnectionStatus('Connection failed')
      setError('Automatic reconnection timed out. Ask the receiving device for a new pairing code.')
      posthog.captureException(new Error('Automatic reconnection timed out'), {
        source: 'sender_recovery',
        status: 'interrupted',
        message: 'Automatic reconnection timed out. Ask the receiving device for a new pairing code.',
      })
      return
    }

    setPairingStatus('Connection interrupted. Trying to reconnect...')
    setConnectionStatus('Reconnecting...')

    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null
      const latestRecovery = readSenderRecovery()
      if (
        latestRecovery &&
        latestRecovery.code === code &&
        latestRecovery.expiresAt > Date.now() &&
        !intentionalDisconnectRef.current
      ) {
        startSenderSocket(code, true)
      } else {
        clearSenderRecovery()
        sessionActiveRef.current = false
        activeSenderCodeRef.current = ''
        setSenderStep('connect')
        setConnectionStatus('Connection failed')
        setError('Automatic reconnection timed out. Ask the receiving device for a new pairing code.')
        posthog.captureException(new Error('Automatic reconnection timed out'), {
          source: 'sender_recovery',
          status: 'interrupted',
          message: 'Automatic reconnection timed out. Ask the receiving device for a new pairing code.',
        })
      }
    }, SENDER_RETRY_DELAY_MS)
  }

  function recoverSenderConnection(code: string) {
    if (
      screenRef.current !== 'send' ||
      intentionalDisconnectRef.current ||
      activeSenderCodeRef.current !== code
    ) {
      return
    }

    const recovery = readSenderRecovery()
    if (!recovery || recovery.code !== code || recovery.expiresAt <= Date.now()) {
      clearSenderRecovery()
      return
    }

    const socketState = socketRef.current?.readyState
    const channelState = dataChannelRef.current?.readyState
    const peerState = peerConnectionRef.current?.connectionState

    if (socketState === WebSocket.CONNECTING) {
      return
    }

    if (
      socketState === WebSocket.OPEN &&
      channelState === 'open' &&
      peerState === 'connected'
    ) {
      clearSenderRecovery()
      return
    }

    if (
      socketState === WebSocket.OPEN &&
      channelState !== 'closed' &&
      peerState !== 'failed' &&
      peerState !== 'closed'
    ) {
      return
    }

    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    closePeerConnection()
    startSenderSocket(code, true)
  }


  function startNewConnection() {
    clearSenderRecovery()
    sessionActiveRef.current = false
    activeSenderCodeRef.current = ''
    recoveryAttemptRef.current = false
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    const socket = socketRef.current
    socketRef.current = null
    if (socket) socket.close()
    closePeerConnection()
    setEnteredCode('')
    setError('Enter a new pairing code from the receiving device to continue.')
    setSenderStep('connect')
  }


  function disconnect() {
    logStep('session.disconnect_requested', 'info', { intentional: true })

    // When the sender explicitly leaves, notify the receiver over the already
    // established WebRTC DataChannel. Unexpected socket/page interruptions do
    // not send this control message, so the receiver can keep its recovery flow.
    const activeChannel = dataChannelRef.current
    if (screenRef.current === 'send' && activeChannel?.readyState === 'open') {
      track('device_disconnected', {
        role: screenRef.current,
        pairing_session_id: pairingSessionIdRef.current,
      })
      try {
        activeChannel.send(JSON.stringify({
          type: 'session-end',
          reason: 'sender-disconnected',
        } satisfies TransferMessage))
      } catch {
        // The receiver will still detect the peer's transport closing.
      }
    }

    // An explicit Disconnect click must never trigger automatic recovery.
    intentionalDisconnectRef.current = true
    sessionActiveRef.current = false
    activeSenderCodeRef.current = ''
    recoveryAttemptRef.current = false
    clearSenderRecovery()
    void clearPersistedFiles()

    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    const socket = socketRef.current

    socketRef.current = null

    if (screenRef.current === 'send' && activeChannel?.readyState === 'open') {
      // Give the reliable DataChannel control message a moment to reach the
      // receiver before the signaling socket closes and announces a peer drop.
      track('device_disconnected', {
        role: screenRef.current,
        pairing_session_id: pairingSessionIdRef.current,
      })
      window.setTimeout(() => {
        if (socket && socket.readyState !== WebSocket.CLOSED) socket.close()
        closePeerConnection()
      }, 250)
    } else {
      if (socket) socket.close()
      closePeerConnection()
    }

    setPairingCode('')
    setCodeExpiresAt(null)
    setCodeSecondsLeft(0)

    setEnteredCode('')

    setPeerJoined(false)

    setPairingStatus('')

    setError('')

    setConnectionStatus('Ready to connect')

    setTransferStatus('')

    setTransferProgress(0)
    setReceivedTexts([])
    setCopiedTextId(null)
    setTextToSend('')
    setSharedContentNotice('')
    setSentText('')
    setShareMode('files')
    setSenderContentType('files')

    setSenderStep('connect')

    setSentFiles([])

    setIsSending(false)

    transferBusyRef.current = false

  }



  function handleFilesSelected(event: React.ChangeEvent<HTMLInputElement>) {
    markFilePickerClosed()

    const selectedFiles = Array.from(event.target.files ?? [])
    logStep('file_picker.selection_returned', 'info', {
      files_count: selectedFiles.length,
      total_bytes: selectedFiles.reduce((total, file) => total + file.size, 0),
    })
    if (selectedFiles.length > 0) {
      track('file_selected', {
        files_count: selectedFiles.length,
        total_bytes: selectedFiles.reduce(
          (total, file) => total + file.size,
          0,
        ),
      })
    }
    setFiles((currentFiles) => {
      const newFiles = selectedFiles.filter(
        (newFile) =>
          !currentFiles.some(
            (existingFile) =>
              existingFile.name === newFile.name &&
              existingFile.size === newFile.size &&
              existingFile.lastModified === newFile.lastModified,
          ),
      )
      const updatedFiles = [...currentFiles, ...newFiles]
      void persistSelectedFiles(updatedFiles).catch(() => {
        // The transfer remains available even when local persistence is blocked.
      })
      return updatedFiles
    })
    event.target.value = ''
  }

  function removeFile(indexToRemove: number) {
    setFiles((currentFiles) => {
      const updatedFiles = currentFiles.filter((_, index) => index !== indexToRemove)
      void persistSelectedFiles(updatedFiles).catch(() => {
        // The transfer remains available even when local persistence is blocked.
      })
      return updatedFiles
    })
  }


  function openFilePicker() {
    logStep('file_picker.open_requested', 'info', {
      session_active: sessionActiveRef.current,
      data_channel_state: dataChannelRef.current?.readyState ?? 'missing',
    })

    track('file_picker_opened', {
      session_active: sessionActiveRef.current,
      data_channel_state: dataChannelRef.current?.readyState ?? 'missing',
    })
    const code = activeSenderCodeRef.current
    if (
      sessionActiveRef.current &&
      !intentionalDisconnectRef.current &&
      /^\d{6}$/.test(code)
    ) {
      // Save before launching Android's native picker, in case the browser reloads.
      saveSenderRecovery(code, 'files', true)

      // Tell the server that the native file picker is opening.
      if (socketRef.current?.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({
          type: 'file-picker-opened',
        }))

        filePickerOpenRef.current = true
      }
    }

    fileInputRef.current?.click()
  }

  function markFilePickerClosed() {
    if (!filePickerOpenRef.current) return

    filePickerOpenRef.current = false

    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({
        type: 'file-picker-closed',
      }))
    }
  }


  function openScreen(nextScreen: Screen) {

    if (nextScreen === 'home') setHomeView('roles')
    if (nextScreen === screen) return

    disconnect()

    setFiles([])
    void clearPersistedFiles()

    setScreen(nextScreen)

    if (nextScreen === 'send') {
      setSenderStep('connect')
      track('send_started')
    }

    if (nextScreen === 'receive') {
      track('receive_started')
    }

    if (fileInputRef.current) fileInputRef.current.value = ''

  }



  async function copyReceivedText(text: string, id: string) {
    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(text)
      } else {
        // Fallback for HTTP/IP deployments where the Clipboard API may be unavailable.
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.focus()
        textarea.select()
        const copied = document.execCommand('copy')
        textarea.remove()
        if (!copied) throw new Error('Clipboard access is unavailable')
      }
      setCopiedTextId(id)
      setError('')
    } catch {
      setError('Could not copy automatically. Select the text and copy it manually.')
      posthog.captureException(new Error('Could not copy received text to clipboard'), {
        source: 'clipboard',
        status: 'failed',
        message: 'Could not copy received text to clipboard.',
      })
    }
  }


  function waitForTransferResponse(
    transferId: string,
    expectedType: TransferResponse['type'],
    timeoutMs: number,
  ): Promise<TransferResponse> {
    const key = `${transferId}:${expectedType}`
    return new Promise((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        pendingTransferAcksRef.current.delete(key)
        reject(new Error(
          expectedType === 'file-ready'
            ? 'The receiving device did not prepare temporary storage in time.'
            : 'The receiving device did not confirm the file data in time.',
        ))
      }, timeoutMs)

      pendingTransferAcksRef.current.set(key, {
        resolve,
        reject,
        timeoutId,
      })
    })
  }

  function sendTransferControl(channel: RTCDataChannel, message: TransferMessage) {
    if (channel.readyState !== 'open') {
      throw new Error('The connection closed during transfer.')
    }
    channel.send(JSON.stringify(message))
  }

  async function sendFiles() {
    logStep('file_transfer.send_requested', 'info', {
      files_count: files.length,
      total_bytes: files.reduce((total, file) => total + file.size, 0),
    })
    const channel = dataChannelRef.current

    if (!channel || channel.readyState !== 'open') {
      setError('Wait until the connection is ready before sending files.')
      return
    }

    if (files.length === 0 || transferBusyRef.current) return

    transferBusyRef.current = true
    setIsSending(true)
    setError('')
    setTransferProgress(0)

    const totalBytes = files.reduce((total, file) => total + file.size, 0)
    logStep('file_transfer.started', 'info', { files_count: files.length, total_bytes: totalBytes })
    track('transfer_started', {
      type: 'files',
      files_count: files.length,
      total_bytes: totalBytes,
    })

    let sentBytes = 0

    try {
      for (const file of files) {
        const transferId = `file-${Date.now()}-${Math.random().toString(36).slice(2)}`

        const readyPromise = waitForTransferResponse(transferId, 'file-ready', 5 * 60_000)
        sendTransferControl(channel, {
          type: 'file-start',
          transferId,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          lastModified: file.lastModified,
        })

        setTransferStatus(`Waiting for the receiver to prepare storage for ${file.name}...`)
        const ready = await readyPromise

        // The receiver reports how much of this exact file it already stored.
        const resumeFrom = ready.type === 'file-ready' && typeof ready.resumeFrom === 'number' ? ready.resumeFrom : 0
        if (!Number.isInteger(resumeFrom) || resumeFrom < 0 || resumeFrom > file.size) {
          throw new Error('The receiving device reported an invalid resume position.')
        }
        if (resumeFrom > 0) {
          sentBytes = Math.min(totalBytes, sentBytes + resumeFrom)
          setTransferProgress(totalBytes === 0 ? 100 : Math.round((sentBytes / totalBytes) * 100))
          setTransferStatus(`Resuming ${file.name} from ${formatFileSize(resumeFrom)}...`)
          logStep('file_transfer.resumed', 'info', { resume_from_bytes: resumeFrom, file_size_bytes: file.size })
          track('file_transfer_resumed', { resume_from_bytes: resumeFrom, file_size_bytes: file.size })
        }

        for (let offset = resumeFrom; offset < file.size;) {
          let batchBytes = 0
          let chunksInBatch = 0

          while (offset < file.size && chunksInBatch < CHUNKS_PER_ACK) {
            await waitForDataChannelCapacity(channel)
            const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer()

            // The channel can close while the browser reads a file slice.
            if (channel.readyState !== 'open') {
              throw new Error('The connection closed while preparing file data.')
            }

            channel.send(buffer)
            offset += buffer.byteLength
            batchBytes += buffer.byteLength
            chunksInBatch += 1
          }

          const acknowledgementPromise = waitForTransferResponse(
            transferId,
            'file-chunk-ack',
            2 * 60_000,
          )
          const expectedReceivedBytes = offset
          sendTransferControl(channel, {
            type: 'file-batch-end',
            transferId,
            expectedReceivedBytes,
          })
          const acknowledgement = await acknowledgementPromise

          if (acknowledgement.type !== 'file-chunk-ack' ||
              acknowledgement.receivedBytes !== expectedReceivedBytes) {
            throw new Error('The receiving device confirmed an unexpected file position.')
          }

          sentBytes = Math.min(totalBytes, sentBytes + batchBytes)
          setTransferProgress(totalBytes === 0 ? 100 : Math.round((sentBytes / totalBytes) * 100))
        }

        const completionPromise = waitForTransferResponse(transferId, 'file-complete', 5 * 60_000)
        sendTransferControl(channel, { type: 'file-end', transferId })
        const completion = await completionPromise
        if (completion.type !== 'file-complete' || completion.receivedBytes !== file.size) {
          throw new Error('The receiving device could not confirm the completed file.')
        }
      }

      setTransferProgress(100)
      setSentFiles(files.map((file) => ({ name: file.name, size: file.size })))
      setSentText('')
      setSenderContentType('files')
      setTransferStatus(`Sent ${files.length} file${files.length === 1 ? '' : 's'} successfully.`)
      clearSenderRecovery()
      void clearPersistedFiles()
      setSenderStep('success')

      logStep('file_transfer.completed', 'info', { files_count: files.length, total_bytes: totalBytes })
      track('file_transfer_completed', {
        files_count: files.length,
        total_bytes: totalBytes,
      })
      trackFileConversion()
    } catch (err) {
      clearPendingTransferAcks('The file transfer was stopped.')
      logStep('file_transfer.failed', 'error', {
        error_message: getErrorMessage(err, 'File transfer failed.').slice(0, 250),
        bytes_sent: sentBytes,
        total_bytes: totalBytes,
      })
      setError(getErrorMessage(err, 'File transfer failed.'))
      setTransferStatus('Transfer failed.')
      posthog.captureException(getErrorMessage(err, 'File transfer failed.'), {
        source: 'webrtc',
        action: 'file_transfer',
        screen: screenRef.current,
        message: getErrorMessage(err, 'File transfer failed.')
      })
    } finally {
      transferBusyRef.current = false
      setIsSending(false)
    }
  }



  async function sendText() {
    const channel = dataChannelRef.current
    const text = textToSend

    logStep('text_transfer.send_requested', 'info', { text_length: text.length })
    track('text_share_started', {
      text_length: text.length,
    })

    if (!channel || channel.readyState !== 'open') {
      setError('Wait until the connection is ready before sending text.')
      return
    }
    if (!text.trim() || transferBusyRef.current || isSending) return

    transferBusyRef.current = true
    setIsSending(true)
    setError('')
    setTransferProgress(0)
    setTransferStatus('Sending text...')

    const messageId = `text-${Date.now()}-${++textMessageCounterRef.current}`

    try {
      await new Promise<void>((resolve, reject) => {
        const timeoutId = window.setTimeout(() => {
          pendingTextAcksRef.current.delete(messageId)
          reject(new Error('The receiving device did not confirm the text. Check the connection and try again.'))
        }, 15_000)

        pendingTextAcksRef.current.set(messageId, {
          resolve,
          reject,
          timeoutId,
        })

        try {
          channel.send(JSON.stringify({ type: 'text-share', id: messageId, text } satisfies TransferMessage))
        } catch (err) {
          posthog.captureException(getErrorMessage(err, 'Could not send the text.'), {
            source: 'webrtc',
            action: 'text_transfer',
            screen: screenRef.current,
            error_code: 'TEXT_TRANSFER_FAILED',
            message: getErrorMessage(err, 'Could not send the text.'),
          })
          window.clearTimeout(timeoutId)
          pendingTextAcksRef.current.delete(messageId)
          reject(err instanceof Error ? err : new Error('Could not send the text.'))
        }
      })

      setSentFiles([])
      setSentText(text)
      setSenderContentType('text')
      setTransferProgress(100)
      setTransferStatus('Text delivered to the receiving device.')
      clearSenderRecovery()
      setSenderStep('success')
      logStep('text_transfer.completed', 'info', { text_length: text.length })
      track('text_transfer_completed', {
        text_length: text.length,
      })
      trackTextConversion()
    } catch (err) {
      logStep('text_transfer.failed', 'error', {
        error_message: getErrorMessage(err, 'Text transfer failed.').slice(0, 250),
        text_length: text.length,
      })

      posthog.captureException(err instanceof Error ? err : new Error(getErrorMessage(err, 'Text transfer failed.')), {
        source: 'webrtc',
        action: 'text_transfer',
        screen: screenRef.current,
        error_code: 'TEXT_TRANSFER_FAILED',
        message: getErrorMessage(err, 'Text transfer failed.'),
      })

      if (!intentionalDisconnectRef.current && screenRef.current === 'send') {
        setError(getErrorMessage(err, 'Text transfer failed.'))
        setTransferStatus('Text transfer failed.')
      }
    } finally {
      transferBusyRef.current = false
      setIsSending(false)
    }
  }


  function sendMoreFiles() {
    setFiles([])
    void clearPersistedFiles()
    setSentFiles([])
    setTextToSend('')
    setSharedContentNotice('')
    setSentText('')
    setShareMode('files')
    setSenderContentType('files')
    setTransferStatus('')
    setTransferProgress(0)
    if (fileInputRef.current) fileInputRef.current.value = ''

    const channel = dataChannelRef.current
    if (!dataChannelReady || !channel || channel.readyState !== 'open') {
      clearSenderRecovery()
      sessionActiveRef.current = false
      activeSenderCodeRef.current = ''
      setEnteredCode('')
      setError('The receiving device is no longer connected. Enter a new pairing code to continue.')
      setPairingStatus('Your previous transfer completed successfully. Connect to a new receiving session to send more files.')
      setSenderStep('connect')

      posthog.captureException(new Error('The receiving device is no longer connected.'), {
        source: 'webrtc',
        status: 'failed',
        message: 'The receiving device is no longer connected.',
      })
      return
    }

    setError('')
    setSenderStep('files')
  }


  async function handleDataChannelMessage(data: unknown) {

    if (typeof data === 'string') {

      let message: TransferMessage

      try {

        message = JSON.parse(data) as TransferMessage

      } catch {

        setError('Received an invalid file-transfer message.')

        posthog.captureException(new Error('Received an invalid file-transfer message.'), {
          source: 'webrtc',
          status: 'failed',
          message: 'Received an invalid file-transfer message.',
        })

        return

      }



      if (
        message.type === 'file-ready' ||
        message.type === 'file-chunk-ack' ||
        message.type === 'file-complete'
      ) {
        const key = `${message.transferId}:${message.type}`
        const pending = pendingTransferAcksRef.current.get(key)
        if (pending) {
          window.clearTimeout(pending.timeoutId)
          pendingTransferAcksRef.current.delete(key)
          pending.resolve(message)
        }
        return
      }

      if (message.type === 'file-error') {
        for (const [key, pending] of pendingTransferAcksRef.current) {
          if (key.startsWith(`${message.transferId}:`)) {
            window.clearTimeout(pending.timeoutId)
            pendingTransferAcksRef.current.delete(key)
            pending.reject(new Error(message.message || 'The receiving device could not save the file.'))
          }
        }
        return
      }

      if (message.type === 'text-share-ack') {
        logStep('text_transfer.ack_received', 'debug')
        const pending = pendingTextAcksRef.current.get(message.id)
        if (pending) {
          window.clearTimeout(pending.timeoutId)
          pendingTextAcksRef.current.delete(message.id)
          pending.resolve()
        }
        return
      }

      if (message.type === 'text-share') {
        logStep('text_transfer.message_received', 'info', {
          text_length: typeof message.text === 'string' ? message.text.length : 0,
        })
        if (typeof message.id !== 'string' || typeof message.text !== 'string') {
          setError('Received an invalid text-sharing message.')
          posthog.captureException(new Error('Received an invalid text-sharing message.'), {
            source: 'webrtc',
            status: 'failed',
            message: 'Received an invalid text-sharing message.',
          })
          return
        }

        if (screenRef.current === 'receive') {
          setReceivedTexts((current) => [
            ...current,
            { id: message.id, text: message.text, receivedAt: Date.now() },
          ])
          setTransferStatus('Received text successfully.')
          setTransferProgress(100)

          const channel = dataChannelRef.current
          if (channel?.readyState === 'open') {
            try {
              channel.send(JSON.stringify({ type: 'text-share-ack', id: message.id } satisfies TransferMessage))
            } catch {
              // The received text remains available even if its acknowledgement cannot be sent.
            }
          }
        }
        return
      }

      if (message.type === 'session-end') {
        // This is an explicit sender action, not a temporary picker/background
        // interruption. Return the receiving device to Home and release its
        // local socket and WebRTC resources.
        if (screenRef.current === 'receive') {
          setPairingStatus('The sending device disconnected.')
          setConnectionStatus('Session ended')
          openScreen('home')
        }
        return
      }

      if (message.type === 'file-batch-end') {
        const incoming = incomingFileRef.current
        const channel = dataChannelRef.current
        if (
          incoming &&
          incoming.transferId === message.transferId &&
          incoming.receivedBytes === message.expectedReceivedBytes &&
          channel?.readyState === 'open'
        ) {
          setTransferProgress(
            incoming.size === 0
              ? 100
              : Math.min(100, Math.round((incoming.receivedBytes / incoming.size) * 100)),
          )
          sendTransferControl(channel, {
            type: 'file-chunk-ack',
            transferId: incoming.transferId,
            receivedBytes: incoming.receivedBytes,
          })
        } else {
          throw new Error('Received an unexpected file batch boundary.')
        }
        return
      }

      if (message.type === 'file-start') {
        if (
          typeof message.transferId !== 'string' ||
          typeof message.name !== 'string' ||
          typeof message.size !== 'number' ||
          !Number.isFinite(message.size) ||
          message.size < 0
        ) {
          setError('Received invalid file information.')
          return
        }

        if (incomingFileRef.current || incomingWriterRef.current) {
          const channel = dataChannelRef.current
          if (channel?.readyState === 'open') {
            sendTransferControl(channel, {
              type: 'file-error',
              transferId: message.transferId,
              message: 'Another file is already being received.',
            })
          }
          return
        }

        const transferKey = typeof message.lastModified === 'number'
          ? getPartialTransferKey(message.name, message.size, message.lastModified)
          : null
        let storageName = `nearshare-${Date.now()}-${Math.random().toString(36).slice(2)}.part`
        let resumeFrom = 0

        // The same file may have been partially received before the connection or browser closed.
        const partial = transferKey ? findPartialTransfer(transferKey) : null
        if (partial) {
          const storedBytes = await getStoredPartialBytes(partial.storageName).catch(() => 0)
          if (storedBytes > 0 && storedBytes <= message.size) {
            resumeFrom = storedBytes
            storageName = partial.storageName
          } else {
            await deleteStoredIncomingFile(partial.storageName).catch(() => undefined)
          }
        }

        // The connection may have closed while stored data was being inspected.
        if (dataChannelRef.current?.readyState !== 'open') return

        const incoming: IncomingFile = {
          transferId: message.transferId,
          name: sanitizeFileName(message.name),
          size: message.size,
          mimeType: message.mimeType || 'application/octet-stream',
          storageName,
          receivedBytes: resumeFrom,
          transferKey,
          resumeFrom,
        }
        incomingFileRef.current = incoming
        setPendingIncomingFile(incoming)
        setTransferStatus(
          resumeFrom > 0
            ? `Incoming file: ${incoming.name}. ${Math.round((resumeFrom / Math.max(1, incoming.size)) * 100)}% was already received - accept to resume.`
            : `Incoming file: ${incoming.name}. Accept to start receiving.`,
        )
        setTransferProgress(incoming.size === 0 ? 0 : Math.round((resumeFrom / incoming.size) * 100))
        logStep('file_transfer.incoming_file_waiting_for_acceptance', 'info', {
          file_size_bytes: incoming.size,
          mime_type: incoming.mimeType,
          resume_from_bytes: resumeFrom,
        })
      } else if (message.type === 'file-end') {
        const incoming = incomingFileRef.current
        const writer = incomingWriterRef.current
        if (!incoming || !writer || incoming.transferId !== message.transferId) return

        try {
          if (incoming.receivedBytes !== incoming.size) {
            throw new Error(`Received ${incoming.receivedBytes} of ${incoming.size} expected bytes.`)
          }

          // Closing commits the completed file into the browser's origin-private storage.
          await writer.close()
          incomingWriterRef.current = null
          incomingFileRef.current = null
          setPendingIncomingFile(null)
          setReceivedFiles((current) => [
            ...current,
            {
              id: incoming.transferId,
              name: incoming.name,
              size: incoming.size,
              mimeType: incoming.mimeType,
              storageName: incoming.storageName,
            },
          ])
          setTransferStatus(`Received ${incoming.name}. It is ready to download.`)
          setTransferProgress(100)

          const channel = dataChannelRef.current
          if (channel?.readyState === 'open') {
            sendTransferControl(channel, {
              type: 'file-complete',
              transferId: incoming.transferId,
              receivedBytes: incoming.receivedBytes,
            })
          }
          removePartialTransfer(incoming.storageName)

          logStep('file_transfer.incoming_file_completed', 'info', {
            file_size_bytes: incoming.receivedBytes,
          })
        } catch (err) {
          const messageText = getErrorMessage(err, 'Could not finish writing the received file.')
          await writer.abort().catch(() => undefined)
          try {
            await deleteStoredIncomingFile(incoming.storageName)
          } catch {
            // Ignore cleanup errors after a failed transfer.
          }
          incomingWriterRef.current = null
          incomingFileRef.current = null
          setPendingIncomingFile(null)
          setError(messageText)
          setTransferStatus('Could not save the received file.')
          const channel = dataChannelRef.current
          if (channel?.readyState === 'open') {
            sendTransferControl(channel, {
              type: 'file-error',
              transferId: incoming.transferId,
              message: messageText,
            })
          }
        }
      }

      return

    }



    const incoming = incomingFileRef.current
    const writer = incomingWriterRef.current

    if (!incoming || !writer) {
      setError('Received file data before temporary storage was ready.')
      return
    }

    try {
      const buffer = data instanceof Blob ? await data.arrayBuffer() : data as ArrayBuffer
      if (!(buffer instanceof ArrayBuffer)) {
        throw new Error('Received an unsupported file-data chunk.')
      }

      await writer.write(buffer)
      incoming.receivedBytes += buffer.byteLength

      // Progress is updated once per acknowledged batch, not once per chunk.
      // The serialized message queue ensures every write in the batch has finished.
    } catch (err) {
      // The transfer was paused or cancelled while this chunk was being written.
      if (incomingWriterRef.current !== writer) return

      const messageText = getErrorMessage(err, 'Could not write a received file chunk.')
      await writer.abort().catch(() => undefined)
      try {
        await deleteStoredIncomingFile(incoming.storageName)
      } catch {
        // Ignore cleanup errors after a failed transfer.
      }
      incomingWriterRef.current = null
      incomingFileRef.current = null
      setPendingIncomingFile(null)
      setError(messageText)
      setTransferStatus('File transfer stopped because the file could not be saved.')

      const channel = dataChannelRef.current
      if (channel?.readyState === 'open') {
        sendTransferControl(channel, {
          type: 'file-error',
          transferId: incoming.transferId,
          message: messageText,
        })
      }
    }
  }

  async function acceptIncomingFile(startOver = false) {
    const incoming = incomingFileRef.current
    if (!incoming || incomingWriterRef.current) return

    try {
      setError('')

      if (startOver && incoming.resumeFrom > 0) {
        await deleteStoredIncomingFile(incoming.storageName).catch(() => undefined)
        incoming.storageName = `nearshare-${Date.now()}-${Math.random().toString(36).slice(2)}.part`
        incoming.resumeFrom = 0
        incoming.receivedBytes = 0
        setTransferProgress(0)
      }
      const resuming = incoming.resumeFrom > 0

      if (typeof navigator.storage?.estimate === 'function') {
        const estimate = await navigator.storage.estimate()
        if (
          typeof estimate.quota === 'number' &&
          typeof estimate.usage === 'number' &&
          incoming.size - incoming.resumeFrom > estimate.quota - estimate.usage
        ) {
          throw new Error('There may not be enough browser storage for this file. Free up storage on this device and try again.')
          posthog.captureException('Not enough browser storage for incoming file.', {
            file_size_bytes: incoming?.size,
            quota_bytes: estimate.quota,
            usage_bytes: estimate.usage,
          })
        }
        
      }

      const prepared = await createIncomingStorageWriter(incoming.storageName, resuming)
      incoming.storageName = prepared.storageName
      const writer = prepared.writer

      const channel = dataChannelRef.current
      if (!channel || channel.readyState !== 'open') {
        if (resuming) {
          // Keep the already stored data so the transfer can be resumed later.
          await writer.close().catch(() => undefined)
        } else {
          await writer.abort().catch(() => undefined)
          await deleteStoredIncomingFile(incoming.storageName).catch(() => undefined)
        }
        posthog.captureException('The sending device disconnected before the file transfer started.', {
          transferId: incoming.transferId,
        })
        throw new Error('The sending device disconnected before the file transfer started.')
      }

      if (incoming.transferKey) {
        savePartialTransfer({
          key: incoming.transferKey,
          name: incoming.name,
          size: incoming.size,
          mimeType: incoming.mimeType,
          storageName: incoming.storageName,
          updatedAt: Date.now(),
        })
      }

      incomingWriterRef.current = writer
      setPendingIncomingFile(null)
      setTransferStatus(resuming ? `Resuming ${incoming.name}...` : `Receiving ${incoming.name}...`)

      sendTransferControl(channel, {
        type: 'file-ready',
        transferId: incoming.transferId,
        resumeFrom: incoming.resumeFrom,
      })
      logStep('file_transfer.storage_ready', 'info', {
        file_size_bytes: incoming.size,
        storage_backend: incoming.storageName.startsWith('idb:') ? 'indexeddb' : 'opfs',
        resume_from_bytes: incoming.resumeFrom,
      })

      track('file_accepted_by_user', {
        file_size_bytes: incoming.size,
        storage_backend: incoming.storageName.startsWith('idb:') ? 'indexeddb' : 'opfs',
      })
    } catch (err) {
      const messageText = getErrorMessage(err, 'Could not prepare temporary storage for this file.')
      // Data from an earlier attempt stays stored so the user can retry the resume.
      if (incoming.resumeFrom === 0) {
        try {
          await deleteStoredIncomingFile(incoming.storageName)
        } catch {
          // The OPFS entry may not have been created.
        }
      }
      setError(messageText)
      setTransferStatus('Could not start receiving the file.')

      const channel = dataChannelRef.current
      if (channel?.readyState === 'open') {
        sendTransferControl(channel, {
          type: 'file-error',
          transferId: incoming.transferId,
          message: messageText,
        })
      }
      incomingFileRef.current = null
      setPendingIncomingFile(null)
    }
  }

  async function downloadReceivedFile(received: ReceivedFile) {
    try {
      const file = await getStoredIncomingFile(received.storageName, received.name, received.mimeType)
      if (file.size !== received.size) {
        throw new Error('The stored file size does not match the completed transfer.')
      }

      // Create the object URL from the OPFS-backed File. This avoids rebuilding
      // the complete file as an in-memory Blob before downloading it.
      const url = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = url
      link.download = received.name
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000)

      setError('')
      setTransferStatus(`Download started for ${received.name}.`)
      logStep('file_transfer.download_requested', 'info', {
        file_size_bytes: received.size,
        mime_type: received.mimeType,
      })
    } catch (err) {
      const messageText = getErrorMessage(err, 'Could not prepare the file download.')
      setError(messageText)
      posthog.captureException(err instanceof Error ? err : new Error(messageText), {
        source: 'file_storage',
        action: 'download_received_file',
        screen: screenRef.current,
      })
    }
  }

  async function removeReceivedFile(received: ReceivedFile) {
    try {
      await deleteStoredIncomingFile(received.storageName)
      setReceivedFiles((current) => current.filter((item) => item.id !== received.id))
      setTransferStatus(`Removed ${received.name} from this browser.`)
    } catch (err) {
      setError(getErrorMessage(err, 'Could not remove the stored file.'))
    }
  }

  function cancelIncomingFile() {
    const incoming = incomingFileRef.current
    if (!incoming) return
    const channel = dataChannelRef.current
    if (channel?.readyState === 'open') {
      sendTransferControl(channel, {
        type: 'file-error',
        transferId: incoming.transferId,
        message: 'The receiving device cancelled the transfer.',
      })
    }
    abortIncomingWriter()
    setTransferStatus('Incoming file cancelled.')
    track('file_transfer_cancelled', {
      transferId: incoming.transferId,
    })
  }



  function waitForDataChannelCapacity(channel: RTCDataChannel): Promise<void> {

    const HIGH_WATER_MARK = 256 * 1024

    if (channel.readyState !== 'open') {

      return Promise.reject(new Error('The connection closed during transfer.'))

    }

    if (channel.bufferedAmount < HIGH_WATER_MARK) return Promise.resolve()



    return new Promise((resolve, reject) => {

      const timeout = window.setTimeout(() => {
        captureDiagnosticLog('file_transfer.backpressure_wait_timed_out', 'error', {
          buffered_amount_bytes: channel.bufferedAmount,
          timeout_ms: 30000,
        })

        cleanup()

        reject(new Error('Timed out while sending file data.'))

      }, 30_000)



      const cleanup = () => {

        window.clearTimeout(timeout)

        channel.removeEventListener('bufferedamountlow', onLow)

        channel.removeEventListener('close', onClose)

      }

      const onLow = () => {

        cleanup()

        resolve()

      }

      const onClose = () => {

        cleanup()

        reject(new Error('The connection closed during transfer.'))

      }



      channel.bufferedAmountLowThreshold = HIGH_WATER_MARK / 2

      channel.addEventListener('bufferedamountlow', onLow, { once: true })

      channel.addEventListener('close', onClose, { once: true })

    })

  }



  const totalSize = files.reduce((total, file) => total + file.size, 0)



  return (

    <div className="app">
      <style>{`
        .device-preparation {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
          align-items: stretch;
          gap: .85rem;
          margin: 2rem 0 0;
          padding: 1.1rem;
          border: 1px solid #dce6df;
          border-radius: 18px;
          background: #fff;
        }
        .device-preparation-card {
          display: flex;
          min-width: 0;
          flex-direction: column;
          align-items: flex-start;
          gap: .45rem;
          padding: .8rem;
          border-radius: 12px;
          background: #f7faf8;
        }
        .device-preparation-icon {
          display: grid;
          width: 42px;
          height: 42px;
          place-items: center;
          border-radius: 12px;
          background: #e3f1e8;
          color: #237a57;
          font-size: 1.35rem;
        }
        .device-preparation-card strong { font-size: .95rem; }
        .device-preparation-card p { margin: 0; color: #64748b; font-size: .83rem; line-height: 1.5; }
        .device-preparation-plus { display: grid; place-items: center; color: #64748b; font-size: 1.2rem; }
        .send-switch-panel {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: .8rem;
          margin-top: 1.4rem;
          padding: 1rem;
          border: 1px solid #e2e8f0;
          border-radius: 14px;
          background: #f8fafc;
        }
        .send-switch-panel p { margin: .2rem 0 0; color: #64748b; font-size: .85rem; line-height: 1.45; }
        .send-switch-button {
          min-height: 42px;
          padding: .65rem .9rem;
          border: 1px solid #cbd5e1;
          border-radius: 10px;
          background: #fff;
          color: #334155;
          font: inherit;
          font-size: .85rem;
          font-weight: 650;
          cursor: pointer;
        }
        .send-switch-button:hover { border-color: #237a57; color: #195e42; }
        .pairing-helper {
          margin: .55rem 0 0;
          color: #64748b;
          font-size: .82rem;
          line-height: 1.5;
        }
        @media (max-width: 600px) {
          .device-preparation { grid-template-columns: 1fr; gap: .55rem; padding: .8rem; }
          .device-preparation-card { display: grid; grid-template-columns: 42px minmax(0, 1fr); column-gap: .75rem; }
          .device-preparation-icon { grid-row: 1 / span 2; }
          .device-preparation-plus { min-height: 18px; transform: rotate(90deg); }
          .send-switch-panel { align-items: stretch; flex-direction: column; }
        }
        .how-it-works {
          width: min(100%, 980px);
          margin: clamp(2.75rem, 6vw, 4.5rem) auto 0;
          text-align: left;
        }
        .how-it-works-heading {
          margin: 0 0 .45rem;
          font-size: clamp(1.35rem, 2.4vw, 1.75rem);
          line-height: 1.2;
        }
        .how-it-works-intro {
          margin: 0 0 1.4rem;
          color: #64748b;
          line-height: 1.6;
        }
        .how-it-works-grid {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 1rem;
        }
        .how-it-works-card {
          min-width: 0;
          padding: 1rem;
          border: 1px solid #e2e8f0;
          border-radius: 16px;
          background: #fff;
          box-shadow: 0 5px 18px rgba(15, 23, 42, .045);
        }
        .how-it-works-art {
          display: flex;
          align-items: center;
          justify-content: center;
          min-height: 112px;
          margin-bottom: .75rem;
          border-radius: 12px;
          background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%);
          overflow: hidden;
        }
        .how-it-works-art svg { width: 100%; max-width: 250px; height: 112px; }
        .how-step-label {
          display: inline-flex;
          align-items: center;
          gap: .4rem;
          margin-bottom: .45rem;
          color: #475569;
          font-size: .75rem;
          font-weight: 700;
          letter-spacing: .07em;
          text-transform: uppercase;
        }
        .how-step-number {
          display: inline-grid;
          width: 1.35rem;
          height: 1.35rem;
          place-items: center;
          border-radius: 50%;
          background: #e0e7ff;
          color: #4338ca;
          font-size: .75rem;
          letter-spacing: 0;
        }
        .how-it-works-card h3 { margin: 0 0 .35rem; font-size: 1rem; }
        .how-it-works-card p { margin: 0; color: #64748b; font-size: .9rem; line-height: 1.55; }
        .step-instruction {
          display: flex;
          align-items: flex-start;
          gap: .8rem;
          margin: 1.15rem 0 1.35rem;
          padding: .9rem 1rem;
          border: 1px solid #dbeafe;
          border-radius: 12px;
          background: #f8fbff;
          color: #334155;
          text-align: left;
        }
        .step-instruction-icon {
          display: inline-grid;
          flex: 0 0 auto;
          width: 1.7rem;
          height: 1.7rem;
          place-items: center;
          border-radius: 50%;
          background: #dbeafe;
          color: #1d4ed8;
          font-weight: 700;
          font-size: .85rem;
        }
        .step-instruction strong { display: block; margin: 0 0 .15rem; font-size: .9rem; }
        .step-instruction p { margin: 0; color: #64748b; font-size: .875rem; line-height: 1.5; }
        .success-actions-note { margin: .85rem 0 1rem; color: #64748b; font-size: .875rem; line-height: 1.5; }
        .share-mode-toggle { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; padding: .35rem; margin: 1rem 0; border: 1px solid #e2e8f0; border-radius: 13px; background: #f8fafc; }
        .share-mode-button { display: inline-flex; align-items: center; justify-content: center; gap: .5rem; min-height: 44px; border: 1px solid transparent; border-radius: 9px; background: transparent; color: #64748b; font: inherit; font-weight: 650; cursor: pointer; }
        .share-mode-button.active { border-color: #c7d2fe; background: #fff; color: #3730a3; box-shadow: 0 1px 3px rgba(15, 23, 42, .08); }
        .text-compose-label { display: block; margin: 1rem 0 .45rem; color: #334155; font-weight: 650; text-align: left; }
        .text-compose-area { display: block; width: 100%; min-height: 180px; resize: vertical; box-sizing: border-box; padding: .9rem 1rem; border: 1px solid #cbd5e1; border-radius: 12px; background: #fff; color: #0f172a; font: inherit; line-height: 1.55; outline: none; }
        .text-compose-area:focus { border-color: #818cf8; box-shadow: 0 0 0 3px rgba(99, 102, 241, .12); }
        .text-compose-footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .4rem; margin: .45rem 0 1rem; color: #64748b; font-size: .78rem; }
        .received-text-list { display: grid; gap: .8rem; margin: 1.2rem 0; text-align: left; }
        .received-text-list h2 { margin: 0; font-size: 1.05rem; }
        .received-text-card { padding: .9rem; border: 1px solid #e2e8f0; border-radius: 12px; background: #fff; }
        .received-text-content { max-height: 280px; overflow: auto; margin: 0 0 .8rem; padding: .8rem; border-radius: 8px; background: #f8fafc; color: #334155; font: .9rem/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; text-align: left; }
        .copy-text-button { min-height: 40px; padding: .55rem .9rem; border: 1px solid #c7d2fe; border-radius: 9px; background: #eef2ff; color: #3730a3; font: inherit; font-weight: 650; cursor: pointer; }
        @media (max-width: 720px) {
          .how-it-works-grid { grid-template-columns: 1fr; gap: .75rem; }
          .how-it-works-card { display: grid; grid-template-columns: 104px minmax(0, 1fr); align-items: center; column-gap: .9rem; padding: .8rem; }
          .how-it-works-art { grid-row: 1 / span 3; min-height: 92px; margin: 0; }
          .how-it-works-art svg { height: 92px; }
          .how-step-label { margin: 0 0 .25rem; }
        }
      `}</style>

      <header className="header">

        <button className="brand" onClick={() => { openScreen('home'); setHomeView('landing') }} aria-label="NearShare home">

          <span className="brand-icon">N</span>

          <span>NearShare</span>

        </button>

        <div className="header-status">
          {screen !== 'home' && <span className="connection-status"><span className="status-dot" />{connectionStatus}</span>}
          <span className="security-badge"><ShieldIcon /> Encrypted in transit</span>
        </div>

      </header>



      <main className="main">

        {screen === 'home' && homeView === 'landing' && (

          <section className="home-screen ns-home">

            <section className="landing-hero">
              <span className="hero-kicker">A simpler way to share</span>
              <h1 className="ns-title">Share. Connect. Done.</h1>
              <p className="ns-subtitle">Transfer files, photos, text and links between your devices in seconds.</p>
              <button className="ns-primary-button hero-button" onClick={() => setHomeView('roles')}>
                Try NearShare <span aria-hidden="true">→</span>
              </button>
              <DeviceIllustration variant="pair" />
            </section>

            <section className="how-it-works" aria-labelledby="how-it-works-title">
              <h2 className="how-it-works-heading" id="how-it-works-title">How NearShare works</h2>
              <p className="how-it-works-intro">Three simple steps to share files and text between your devices.</p>
              <div className="how-it-works-grid">
                <article className="how-it-works-card">
                  <div className="how-it-works-art"><WorkflowIllustration kind="connect" /></div>
                  <div className="how-step-label"><span className="how-step-number">1</span> First, connect</div>
                  <h3>Pair your devices</h3>
                  <p>Choose Receive files on one device, then enter its six-digit code on the device sending files.</p>
                </article>
                <article className="how-it-works-card">
                  <div className="how-it-works-art"><WorkflowIllustration kind="choose" /></div>
                  <div className="how-step-label"><span className="how-step-number">2</span> Next, choose</div>
                  <h3>Select your files</h3>
                  <p>Choose files, or switch to Text to share a link, note, message or code snippet.</p>
                </article>
                <article className="how-it-works-card">
                  <div className="how-it-works-art"><WorkflowIllustration kind="transfer" /></div>
                  <div className="how-step-label"><span className="how-step-number">3</span> Finally, transfer</div>
                  <h3>Send and receive</h3>
                  <p>Files transfer directly between devices when possible, or through an encrypted relay. Shared text appears on the receiving device ready to copy.</p>
                </article>
              </div>
            </section>

            <div className="home-actions">
              <button className="ns-primary-button" onClick={() => openScreen('send')}>
                <SendIcon /> Send files or text
              </button>
              <button className="ns-secondary-button" onClick={() => openScreen('receive')}>
                <DownloadIcon /> Receive files or text
              </button>
            </div>

            <section className="audience" aria-labelledby="audience-title">
              <div className="audience-intro">
                <h2 id="audience-title">Who can use NearShare?</h2>
                <p>NearShare is designed for anyone who needs a simple way to transfer files between their devices.</p>
              </div>
              <div className="audience-grid">
                <article className="audience-card">
                  <span className="audience-icon green"><DevicesIcon /></span>
                  <h3>iPhone and Windows users</h3>
                  <p>Move photos, videos, documents and links between different ecosystems.</p>
                </article>
                <article className="audience-card">
                  <span className="audience-icon indigo"><PaletteIcon /></span>
                  <h3>Creators, designers and developers</h3>
                  <p>Transfer project assets, screenshots and code snippets.</p>
                </article>
                <article className="audience-card">
                  <span className="audience-icon green"><ShopIcon /></span>
                  <h3>Shops and client-facing businesses</h3>
                  <p>Receive customer files at print shops, repair counters and service desks.</p>
                </article>
                <article className="audience-card">
                  <span className="audience-icon amber"><PeopleIcon /></span>
                  <h3>People using shared or borrowed computers</h3>
                  <p>Get and share documents without signing into personal accounts.</p>
                </article>
              </div>
            </section>

            <div className="privacy-note"><span aria-hidden="true">◇</span><span>Designed for direct transfers, with an encrypted relay when your network requires it.</span></div>

          </section>

        )}

        {screen === 'home' && homeView === 'roles' && (
          <section className="role-screen">
            <button className="back-button" onClick={() => setHomeView('landing')}>← Back</button>
            <h1>Choose device roles</h1>
            <p className="role-intro">Select which device will send files and which will receive them.</p>
            <div className="role-grid">
              <article className="role-card role-card-sender">
                <DeviceIllustration variant="laptop" />
                <span className="ns-badge">Sender</span>
                <h2>Send files</h2>
                <p>Choose this option if you want to send files, photos, text or links.</p>
                <button className="ns-primary-button" onClick={() => openScreen('send')}><SendIcon /> I want to send</button>
              </article>
              <span className="role-switch" aria-hidden="true">↔</span>
              <article className="role-card role-card-receiver">
                <DeviceIllustration variant="phone" />
                <span className="ns-badge receiver">Receiver</span>
                <h2>Receive files</h2>
                <p>Choose this option if you want to receive files, photos, text or links.</p>
                <button className="ns-secondary-button" onClick={() => openScreen('receive')}><DownloadIcon /> I want to receive</button>
              </article>
            </div>
            <SecurityNote />
          </section>
        )}



        {screen === 'send' && (
          <section className={`sub-screen ns-screen send-screen send-${senderStep}`}>
            <button className="back-button" onClick={() => openScreen('home')}>← Back</button>

            {senderStep !== 'connect' && (
              <div className="eyebrow">
                {senderStep === 'files' ? 'STEP 2 OF 3' : 'STEP 3 OF 3'}
              </div>
            )}

            {senderStep === 'connect' && (
              <>
                {sharedContentNotice && <div className="peer-connected" role="status"><strong>Content received from Share</strong><p>{sharedContentNotice}</p></div>}
                <h1 className="ns-heading">Enter the pairing code</h1>
                <p className="intro">You'll connect to the other device and start sharing files or text.</p>
                <DeviceIllustration variant="pair" />

                <div className="ns-code-form">
                  <label htmlFor="pairing-code">Code from your receiving device</label>
                  <p className="ns-section-text" id="pairing-code-help">On your other device, choose Receive files to see the code.</p>
                  <div className="code-input-wrap">
                    <div className="code-input-cells" aria-hidden="true">
                      {Array.from({ length: 6 }, (_, index) => <span key={index}>{enteredCode[index] || '–'}</span>)}
                    </div>
                    <input
                      id="pairing-code"
                      className="pairing-code-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      aria-describedby="pairing-code-help"
                      value={enteredCode}
                      onChange={(event) => {
                        setEnteredCode(event.target.value.replace(/\D/g, '').slice(0, 6))
                        setError('')
                      }}
                    />
                  </div>
                  <button
                    className="ns-primary-button"
                    onClick={connectToCode}
                    disabled={enteredCode.length !== 6 || connectionStatus === 'Connecting...'}
                  >
                    <span aria-hidden="true">→</span> Connect
                  </button>
                </div>

                {pairingStatus && <p className="pairing-status" role="status">{pairingStatus}</p>}
                {connectionStatus === 'Establishing connection...' && (
                  <p className="pairing-status">Establishing secure connection...</p>
                )}
                {error && <p className="pairing-error" role="alert">{error}</p>}
                <SecurityNote />

                <div className="ns-switch">
                  <p>Want to receive files on this device instead?</p>
                  <button type="button" className="ns-secondary-button" onClick={() => openScreen('receive')}>
                    <SwitchIcon /> Switch to receiving mode
                  </button>
                </div>
              </>
            )}


            {senderStep === 'files' && (
              <>
                <h1>{shareMode === 'files' ? 'Add files' : 'Share text'}</h1>
                <p className="intro">Your devices are connected. Choose whether to send files or a text message.</p>
                <div className="step-instruction">
                  <span className="step-instruction-icon">2</span>
                  <div><strong>Select what you want to share</strong><p>Send documents and media, or share a link, note, message or code snippet. Your content travels over an encrypted connection between your devices.</p></div>
                </div>

                <div className="share-mode-toggle" role="tablist" aria-label="Choose what to share">
                  <button type="button" role="tab" aria-selected={shareMode === 'files'} className={`share-mode-button ${shareMode === 'files' ? 'active' : ''}`} onClick={() => setShareMode('files')} disabled={isSending}>
                    <span aria-hidden="true">▤</span> Files
                  </button>
                  <button type="button" role="tab" aria-selected={shareMode === 'text'} className={`share-mode-button ${shareMode === 'text' ? 'active' : ''}`} onClick={() => setShareMode('text')} disabled={isSending}>
                    <span aria-hidden="true">T</span> Text
                  </button>
                </div>

                {dataChannelReady ? (
                  <div className="peer-connected" role="status">
                    <strong>{isRelayed ? 'Relay connection ready' : 'Direct connection ready'}</strong>
                    <p>You can now send files or text to the receiving device.</p>
                  </div>
                ) : connectionStatus === 'Reconnecting...' ? (
                  <div className="peer-connected" role="status">
                    <strong>Restoring connection</strong>
                    <p>NearShare is trying to reconnect to the same receiving session. Keep both devices open.</p>
                  </div>
                ) : (
                  <div className="connection-lost" role="alert">
                    <strong>Connection lost</strong>
                    <p>The receiving device is no longer connected. You can retry automatically while the recovery window is active, or enter a new pairing code.</p>
                    <button type="button" className="ns-primary-button" onClick={startNewConnection}>
                      <SwitchIcon /> Create new connection
                    </button>
                  </div>
                )}

                {shareMode === 'files' ? (
                  <>
                    <button className="file-picker" onClick={openFilePicker}>
                      <span className="file-picker-icon" aria-hidden="true">+</span>
                      <span className="file-picker-title">{files.length > 0 ? 'Add more files' : 'Select files from your device'}</span>
                      <span className="file-picker-description">Choose documents, photos, videos, or other files</span>
                    </button>
                    <input ref={fileInputRef} type="file" multiple hidden onChange={handleFilesSelected} />

                    {files.length > 0 && (
                      <div className="selected-files">
                        <div className="selected-files-header">
                          <h2>Selected files ({files.length})</h2>
                          <span className="total-size">Total: {formatFileSize(totalSize)}</span>
                        </div>
                        {files.map((file, index) => (
                          <div className="file-row" key={`${file.name}-${file.lastModified}-${index}`}>
                            <span className="file-symbol" aria-hidden="true">▤</span>
                            <span className="file-details">
                              <span className="file-name">{file.name}</span>
                              <span className="file-size">{formatFileSize(file.size)}</span>
                            </span>
                            <button className="remove-file-button" onClick={() => removeFile(index)} aria-label={`Remove ${file.name}`} title="Remove file">×</button>
                          </div>
                        ))}
                      </div>
                    )}

                    {isSending && (
                      <>
                        <p className="pairing-status" role="status">Sending files... {transferProgress}%</p>
                        <progress className="transfer-progress" max={100} value={transferProgress} />
                      </>
                    )}
                    <button
                      className="connect-button"
                      onClick={() => void sendFiles()}
                      disabled={files.length === 0 || isSending || !dataChannelReady}
                    >
                      {isSending ? 'Sending...' : `Send ${files.length} file${files.length === 1 ? '' : 's'}`}
                    </button>
                  </>
                ) : (
                  <>
                    <label className="text-compose-label" htmlFor="nearshare-text-to-send">Text to share</label>
                    <textarea
                      id="nearshare-text-to-send"
                      className="text-compose-area"
                      value={textToSend}
                      onChange={(event) => setTextToSend(event.target.value)}
                      placeholder="Paste a link, message, note or code snippet..."
                      maxLength={100000}
                      rows={8}
                      spellCheck={false}
                      disabled={isSending}
                    />
                    <div className="text-compose-footer">
                      <span>{textToSend.length.toLocaleString()} / 100,000 characters</span>
                      <span>Text stays in this transfer session.</span>
                    </div>
                    {isSending && (
                      <p className="pairing-status" role="status">Waiting for the receiving device to confirm...</p>
                    )}
                    <button
                      className="connect-button"
                      onClick={() => void sendText()}
                      disabled={!textToSend.trim() || isSending || !dataChannelReady}
                    >
                      {isSending ? 'Sending text...' : 'Send text'}
                    </button>
                  </>
                )}

                {error && <p className="pairing-error" role="alert">{error}</p>}
                {!dataChannelReady && !error && (
                  <p className="pairing-error" role="alert">
                    The connection is unavailable. Reconnect before sending {shareMode === 'files' ? 'files' : 'text'}.
                  </p>
                )}
              </>
            )}

            {senderStep === 'success' && (
              <>
                <h1>{senderContentType === 'text' ? 'Text sent successfully!' : 'Files sent successfully!'}</h1>
                <p className="intro">{senderContentType === 'text' ? 'The receiving device confirmed your text.' : 'NearShare has finished sending the selected files.'}</p>
                <div className="step-instruction">
                  <span className="step-instruction-icon">3</span>
                  <div><strong>What would you like to do next?</strong><p><b>Send more</b> keeps this connection open so you can share another file or text. <b>Disconnect</b> ends the session on both devices.</p></div>
                </div>
                {!dataChannelReady && error && (
                  <p className="pairing-error" role="alert">{error}</p>
                )}
                <div className="peer-connected" role="status">
                  <strong>Transfer complete</strong>
                  {senderContentType === 'text' ? (
                    <p>Text delivered and confirmed by the receiving device.</p>
                  ) : (
                    <p>{sentFiles.length} file{sentFiles.length === 1 ? '' : 's'} sent · {formatFileSize(sentFiles.reduce((total, file) => total + file.size, 0))} total</p>
                  )}
                </div>
                {senderContentType === 'text' ? (
                  <div className="selected-files">
                    <div className="selected-files-header"><h2>Sent text</h2></div>
                    <pre className="received-text-content">{sentText}</pre>
                  </div>
                ) : (
                  <div className="selected-files">
                    <div className="selected-files-header">
                      <h2>Sent files ({sentFiles.length})</h2>
                    </div>
                    {sentFiles.map((file, index) => (
                      <div className="file-row" key={`${file.name}-${index}`}>
                        <span className="file-symbol" aria-hidden="true">✓</span>
                        <span className="file-details">
                          <span className="file-name">{file.name}</span>
                          <span className="file-size">{formatFileSize(file.size)}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <button className="connect-button" onClick={sendMoreFiles}>Send more</button>
                <button className="connect-button" onClick={() => openScreen('home')}>Disconnect</button>
              </>
            )}
          </section>
        )}


        {screen === 'receive' && (

          <section className="sub-screen ns-screen receive-screen">

            <button className="back-button" onClick={() => openScreen('home')}>← Back</button>

            <h1 className="ns-heading">
              {dataChannelReady ? 'Connected and ready' : peerJoined ? 'Connecting to your device' : 'Waiting for a connection'}
            </h1>

            <p className="intro">
              {dataChannelReady ? 'Keep this page open to receive files and text.' : 'Your device is ready to receive files and text.'}
            </p>

            <div className="ns-code-block">
              <div className="receive-code-art">
                <DeviceIllustration variant="code" />
                <div className="ns-code" aria-label="Pairing code">
                  {pairingCode ? `${pairingCode.slice(0, 3)} ${pairingCode.slice(3)}` : '--- ---'}
                </div>
              </div>
              <p className="code-help"><ShieldIcon /> Share this code with the device that will send files. Keep this page open while connecting.</p>
              <span className="ns-badge">
                {peerJoined
                  ? 'Pairing code used'
                  : codeExpiresAt === null
                    ? 'Preparing your pairing code...'
                    : `Code expires in ${formatCountdown(codeSecondsLeft)}`}
              </span>
            </div>

            {!peerJoined && !senderTemporarilyDisconnected && (
              <div className="ns-card ns-info">
                <h2 className="ns-card-title"><InfoIcon /> What happens next?</h2>
                <ol className="ns-steps">
                  <li>On the other device, choose <b>Send files</b>.</li>
                  <li>Enter the pairing code shown above.</li>
                  <li>Start sharing files or text.</li>
                </ol>
              </div>
            )}

            <div className="waiting-indicator"><span className="status-dot" />{pairingStatus || 'Connecting to signaling server...'}</div>

            {(peerJoined || senderTemporarilyDisconnected) && (
              <div className="peer-connected" role="status">
                <strong>
                  {senderTemporarilyDisconnected
                    ? 'Connection ready!'
                    : dataChannelReady
                      ? (isRelayed ? 'Relay connection ready!' : 'Direct connection ready!')
                      : 'Device paired!'}
                </strong>

                <p>
                  {senderTemporarilyDisconnected
                    ? 'You can now receive files or text from the other device.'
                    : dataChannelReady
                      ? 'You can now receive files or text from the other device.'
                      : 'Negotiating a connection...'}
                </p>
              </div>
            )}

            {error && <p className="pairing-error" role="alert">{error}</p>}

            {transferStatus && <p className="pairing-status" role="status">{transferStatus}</p>}

            {pendingIncomingFile && (
              <div className="incoming-file-prompt">
                <div className="incoming-file-details">
                  <strong>{pendingIncomingFile.name}</strong>
                  <span>{formatFileSize(pendingIncomingFile.size)}</span>
                </div>
                <p>
                  {pendingIncomingFile.resumeFrom > 0
                    ? `${Math.round((pendingIncomingFile.resumeFrom / Math.max(1, pendingIncomingFile.size)) * 100)}% (${formatFileSize(pendingIncomingFile.resumeFrom)}) of this file was saved from an interrupted transfer. The sender will continue from there.`
                    : 'NearShare will temporarily store this file in your browser, then let you download it when the transfer is complete.'}
                </p>
                <button className="connect-button" onClick={() => void acceptIncomingFile()}>
                  {pendingIncomingFile.resumeFrom > 0 ? 'Resume receiving file' : 'Accept and receive file'}
                </button>
                {pendingIncomingFile.resumeFrom > 0 && (
                  <button className="cancel-incoming-button" onClick={() => void acceptIncomingFile(true)}>Start over</button>
                )}
                <button className="cancel-incoming-button" onClick={cancelIncomingFile}>Cancel transfer</button>
              </div>
            )}

            {(transferStatus || transferProgress > 0) && <progress className="transfer-progress" max={100} value={transferProgress} />}

            {((peerJoined && dataChannelReady) || senderTemporarilyDisconnected) && (
              <div className="step-instruction">
                <span className="step-instruction-icon">2</span>
                <div><strong>Ready to receive</strong><p>Keep this page open. Incoming files are stored temporarily in this browser and can be downloaded when complete. Shared text will appear below, where you can copy it.</p></div>
              </div>
            )}

            {receivedFiles.length > 0 && (

              <div className="selected-files">

                <h2>Received files</h2>

                {receivedFiles.map((received) => (
                  <div className="received-file-row" key={received.id}>
                    <div className="received-file-details">
                      <strong>{received.name}</strong>
                      <span>{formatFileSize(received.size)}</span>
                    </div>
                    <div className="received-file-actions">
                      <button className="received-file-download" onClick={() => void downloadReceivedFile(received)}>
                        Download
                      </button>
                      <button className="received-file-remove" onClick={() => void removeReceivedFile(received)}>
                        Remove
                      </button>
                    </div>
                  </div>
                ))}

              </div>

            )}

            {receivedTexts.length > 0 && (
              <div className="received-text-list">
                <h2>Received text ({receivedTexts.length})</h2>
                {receivedTexts.map((item) => (
                  <article className="received-text-card" key={item.id}>
                    <pre className="received-text-content">{item.text}</pre>
                    <button className="copy-text-button" onClick={() => void copyReceivedText(item.text, item.id)}>
                      {copiedTextId === item.id ? 'Copied!' : 'Copy text'}
                    </button>
                  </article>
                ))}
              </div>
            )}

            <button className="ns-secondary-button" onClick={() => openScreen('send')}>
              <SwitchIcon /> Switch to sending mode
            </button>

            {peerJoined && <button className="disconnect-button" onClick={() => openScreen('home')}>Disconnect</button>}

          </section>

        )}

      </main>



      <SiteFooter />
      <ExitSurvey />
    </div>

  )

}

function ShieldIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2 4 5v6c0 5 3.3 8.8 8 11 4.7-2.2 8-6 8-11V5z" />
      <rect x="9" y="10.5" width="6" height="5" rx="1" />
      <path d="M10.5 10.5V9a1.5 1.5 0 0 1 3 0v1.5" />
    </svg>
  )
}

function SecurityNote() {
  return (
    <div className="security-note">
      <span className="security-note-icon"><ShieldIcon /></span>
      <div>
        <strong>Your files are encrypted during transfer</strong>
        <p>NearShare uses WebRTC to transfer files and text between your devices.</p>
      </div>
    </div>
  )
}

function DeviceIllustration({ variant }: { variant: 'pair' | 'laptop' | 'phone' | 'code' }) {
  const laptop = variant !== 'phone'
  const phone = variant === 'pair' || variant === 'phone'
  const laptopTransform = variant === 'pair' ? 'translate(26 35)' : 'translate(80 22) scale(1.05)'
  const phoneTransform = variant === 'pair' ? 'translate(263 42) rotate(6 31 58)' : 'translate(148 12) scale(1.08)'

  return (
    <svg className={`device-art device-art-${variant}`} viewBox="0 0 360 175" aria-hidden="true">
      <ellipse cx="180" cy="126" rx="158" ry="42" fill={variant === 'code' || variant === 'phone' ? '#e5f0ff' : '#ddf6e9'} />
      {variant === 'pair' && <path d="M207 60c16-25 43-31 63-17" fill="none" stroke="#06a16a" strokeWidth="3" strokeDasharray="5 7" strokeLinecap="round" />}
      {laptop && (
        <g transform={laptopTransform}>
          <rect x="16" y="3" width="174" height="113" rx="7" fill="#172b50" />
          <rect x="23" y="10" width="160" height="98" rx="3" fill="#dbeaff" />
          {variant !== 'code' && <path d="m93 39-35 17 14 5 8 17 9-12 15 10 7-43z" fill="#00a56b" />}
          <path d="M3 116h201l-11 11H15z" fill="#8ca7c5" stroke="#172b50" strokeWidth="3" strokeLinejoin="round" />
          <path d="M76 117h55l-5 4H81z" fill="#5c7799" />
        </g>
      )}
      {phone && (
        <g transform={phoneTransform}>
          <rect x="0" y="0" width="62" height="120" rx="12" fill="#172b50" />
          <rect x="5" y="5" width="52" height="110" rx="8" fill="#dbeaff" />
          <rect x="22" y="8" width="18" height="4" rx="2" fill="#172b50" />
          {variant === 'phone'
            ? <path d="M31 35v29m-12-11 12 12 12-12M17 76h28" fill="none" stroke="#3487f6" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
            : <path d="m43 43-29 14 11 4 6 14 7-10 8 5 6-31z" fill="#00a56b" />}
        </g>
      )}
    </svg>
  )
}

function DevicesIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2.5" y="6" width="7" height="13" rx="1.5" />
      <path d="M5.5 16.5h1M9.5 9.5H20a1 1 0 0 1 1 1V17a1 1 0 0 1-1 1h-7.5M12.5 21h8.5" />
    </svg>
  )
}

function PaletteIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3a9 9 0 0 0 0 18c1.4 0 2-1 1.5-2.2-.5-1.2.2-2.3 1.6-2.3H17a4 4 0 0 0 4-4c0-5-4-9.5-9-9.5z" />
      <path d="M7.5 11h.01M10 7.5h.01M14.5 7.5h.01" />
    </svg>
  )
}

function ShopIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9.5 5.5 4h13L20 9.5M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0M5.5 12.5V20h13v-7.5M10 20v-4.5h4V20" />
    </svg>
  )
}

function PeopleIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8" r="3" />
      <circle cx="5.5" cy="10" r="2.2" />
      <circle cx="18.5" cy="10" r="2.2" />
      <path d="M6.5 19v-1.5A3.5 3.5 0 0 1 10 14h4a3.5 3.5 0 0 1 3.5 3.5V19M1.5 18.5V17a2.7 2.7 0 0 1 2.7-2.7M22.5 18.5V17a2.7 2.7 0 0 0-2.7-2.7" />
    </svg>
  )
}

function SendIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M21 3 10 14M21 3l-7 18-4-7-7-4z" />
    </svg>
  )
}

function DownloadIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3v12m0 0-4-4m4 4 4-4M4 20h16" />
    </svg>
  )
}

function SwitchIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 8h14m0 0-3-3m3 3-3 3M20 16H6m0 0 3-3m-3 3 3 3" />
    </svg>
  )
}

function InfoIcon() {
  return (
    <svg className="ns-icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </svg>
  )
}

function WorkflowIllustration({ kind }: { kind: 'connect' | 'choose' | 'transfer' }) {
  if (kind === 'connect') {
    return (
      <svg viewBox="0 0 250 112" role="img" aria-label="A phone and computer pairing with a code">
        <rect x="22" y="13" width="54" height="84" rx="10" fill="#ffffff" stroke="#64748b" strokeWidth="2" />
        <rect x="29" y="23" width="40" height="60" rx="4" fill="#eef2ff" />
        <circle cx="49" cy="90" r="2.5" fill="#94a3b8" />
        <rect x="145" y="23" width="82" height="55" rx="5" fill="#ffffff" stroke="#64748b" strokeWidth="2" />
        <path d="M137 86h98l-8 8h-82z" fill="#cbd5e1" stroke="#64748b" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M78 54h57" stroke="#6366f1" strokeWidth="2.5" strokeDasharray="4 4" strokeLinecap="round" />
        <path d="m127 47 8 7-8 7" fill="none" stroke="#6366f1" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        <rect x="88" y="34" width="40" height="24" rx="6" fill="#e0e7ff" stroke="#a5b4fc" />
        <text x="108" y="49.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#4338ca">123456</text>
        <circle cx="49" cy="48" r="10" fill="#c7d2fe" />
        <path d="M43 48h12M49 42v12" stroke="#4f46e5" strokeWidth="2" strokeLinecap="round" />
        <rect x="161" y="38" width="50" height="7" rx="3.5" fill="#e2e8f0" />
        <rect x="161" y="51" width="34" height="6" rx="3" fill="#c7d2fe" />
      </svg>
    )
  }

  if (kind === 'choose') {
    return (
      <svg viewBox="0 0 250 112" role="img" aria-label="Selecting files to send">
        <rect x="75" y="13" width="69" height="86" rx="8" fill="#ffffff" stroke="#94a3b8" strokeWidth="2" />
        <path d="M124 13v20h20" fill="#e0e7ff" stroke="#94a3b8" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M90 47h37M90 57h37M90 67h26" stroke="#cbd5e1" strokeWidth="4" strokeLinecap="round" />
        <rect x="91" y="78" width="36" height="12" rx="4" fill="#e0e7ff" />
        <path d="M108 81v6M105 84h6" stroke="#4f46e5" strokeWidth="1.6" strokeLinecap="round" />
        <rect x="36" y="29" width="34" height="43" rx="6" fill="#dbeafe" stroke="#93c5fd" strokeWidth="1.5" />
        <path d="M44 42h18M44 50h14M44 58h10" stroke="#3b82f6" strokeWidth="2.5" strokeLinecap="round" />
        <rect x="153" y="39" width="39" height="47" rx="6" fill="#ede9fe" stroke="#c4b5fd" strokeWidth="1.5" />
        <path d="M162 52h20M162 60h20M162 68h13" stroke="#8b5cf6" strokeWidth="2.5" strokeLinecap="round" />
        <circle cx="202" cy="30" r="17" fill="#4f46e5" />
        <path d="M202 22v16M194 30h16" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" />
      </svg>
    )
  }

  return (
    <svg viewBox="0 0 250 112" role="img" aria-label="Files moving from one device to another">
      <rect x="14" y="20" width="55" height="73" rx="9" fill="#ffffff" stroke="#64748b" strokeWidth="2" />
      <rect x="21" y="29" width="41" height="51" rx="4" fill="#eef2ff" />
      <circle cx="41.5" cy="86" r="2.5" fill="#94a3b8" />
      <rect x="181" y="25" width="58" height="42" rx="4" fill="#ffffff" stroke="#64748b" strokeWidth="2" />
      <path d="M173 75h74l-7 7h-60z" fill="#cbd5e1" stroke="#64748b" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M75 55h96" stroke="#6366f1" strokeWidth="3" strokeLinecap="round" />
      <path d="m161 45 11 10-11 10" fill="none" stroke="#6366f1" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="91" y="27" width="28" height="35" rx="4" fill="#dbeafe" stroke="#93c5fd" strokeWidth="1.5" />
      <path d="M98 38h14M98 45h14M98 52h9" stroke="#3b82f6" strokeWidth="2" strokeLinecap="round" />
      <rect x="128" y="48" width="25" height="31" rx="4" fill="#ede9fe" stroke="#c4b5fd" strokeWidth="1.5" />
      <path d="M134 58h13M134 64h13M134 70h8" stroke="#8b5cf6" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="208" cy="44" r="9" fill="#dcfce7" stroke="#86efac" />
      <path d="m204 44 3 3 5-6" fill="none" stroke="#16a34a" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}


function formatCountdown(totalSeconds: number): string {
  const safeSeconds = Math.max(0, totalSeconds)
  const minutes = Math.floor(safeSeconds / 60)
  const seconds = safeSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function sanitizeFileName(name: string): string {

  const cleaned = name.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f]/g, '').trim()

  return cleaned || 'received-file'

}







function getErrorMessage(error: unknown, fallback: string): string {

  return error instanceof Error ? error.message : fallback

}



function formatFileSize(bytes: number): string {

  if (bytes < 1024) return `${bytes} B`

  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`

  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`

  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`

}



export default App

// Wiederverwendung der eingebetteten Electron-Blockliste. Nur neue Bereiche reisen vom Build-PC zu GitHub.
import { closeSync, createReadStream, fstatSync, openSync, readSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

export async function sha256(file) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(file)) hash.update(block)
  return hash.digest('hex')
}
function read(fd, pos, bytes) {
  const buf = Buffer.allocUnsafe(bytes)
  let n = 0
  while (n < bytes) {
    const got = readSync(fd, buf, n, bytes - n, pos + n)
    if (!got) throw Error('Unvollständige Datei')
    n += got
  }
  return buf
}
function write(fd, buf) {
  for (let n = 0; n < buf.length;) {
    const written = writeSync(fd, buf, n)
    if (!written) throw Error('Schreibfehler')
    n += written
  }
}
function blocks(fd) {
  const total = fstatSync(fd).size
  const size = read(fd, total - 4, 4).readUInt32BE()
  if (size > 32 * 1024 ** 2 || size + 4 >= total) throw Error('Blockliste fehlt')
  const map = JSON.parse(inflateRawSync(read(fd, total - size - 4, size), { maxOutputLength: 64 * 1024 ** 2 }))
  const file = map.files[0]
  if (String(map.version) !== '2' || map.files.length !== 1 || file.offset !== 0 || file.sizes.length !== file.checksums.length)
    throw Error('Unerwartete Blockliste')
  let offset = 0
  const entries = file.sizes.map((len, i) => {
    if (!Number.isSafeInteger(len) || len < 1 || !file.checksums[i]) throw Error('Ungültiger Block')
    const entry = { key: len + ':' + file.checksums[i], offset, len }
    offset += len
    return entry
  })
  if (offset + size + 4 !== total) throw Error('Blockliste deckt die Datei nicht ab')
  entries.push({ offset, len: size + 4 })
  return entries
}
function copy(fd, pos, length, out) {
  for (let i = 0; i < length; i += 1024 ** 2) write(out, read(fd, pos + i, Math.min(1024 ** 2, length - i)))
}
export async function makeDelta(base, target, patch) {
  const src = openSync(base, 'r'), dst = openSync(target, 'r')
  try {
    const old = new Map(blocks(src).filter(b => b.key).map(b => [b.key, b.offset]))
    const ops = []
    for (const b of blocks(dst)) {
      const pos = old.get(b.key) ?? -1, last = ops.at(-1)
      if (last && (pos === -1 ? last[0] === -1 : last[0] >= 0 && last[0] + last[1] === pos)) last[1] += b.len
      else ops.push([pos, b.len])
    }
    const head = Buffer.from(JSON.stringify({ version: 1, base: await sha256(base), target: await sha256(target), ops }))
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(head.length)
    const out = openSync(patch, 'w')
    try {
      write(out, prefix); write(out, head)
      let at = 0
      for (const [pos, len] of ops) {
        if (pos === -1) copy(dst, at, len, out)
        at += len
      }
    } finally { closeSync(out) }
  } finally { closeSync(src); closeSync(dst) }
}
export async function applyDelta(base, patch, target, expected) {
  const src = openSync(base, 'r'), delta = openSync(patch, 'r')
  try {
    const n = read(delta, 0, 4).readUInt32BE()
    if (!n || n > 16 * 1024 ** 2) throw Error('Ungültige Kopfgröße')
    const head = JSON.parse(read(delta, 4, n))
    if (head.version !== 1 || head.target !== expected || head.base !== await sha256(base)) throw Error('Basis oder Ziel stimmt nicht')
    const out = openSync(target, 'wx')
    try {
      let cursor = 4 + n, size = 0
      for (const [pos, len] of head.ops) {
        if (!Number.isSafeInteger(pos) || pos < -1 || !Number.isSafeInteger(len) || len <= 0 || (size += len) >= 2 ** 31)
          throw Error('Ungültiger Kopierbereich')
        if (pos < 0) { copy(delta, cursor, len, out); cursor += len }
        else copy(src, pos, len, out)
      }
      if (cursor !== fstatSync(delta).size) throw Error('Überzählige Daten')
    } finally { closeSync(out) }
  } finally { closeSync(src); closeSync(delta) }
  if (await sha256(target) !== expected) throw Error('Zusammengesetztes Paket weicht vom Build ab')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'create') await makeDelta(...process.argv.slice(3))
  else if (process.argv[2] === 'apply') await applyDelta(...process.argv.slice(3))
  else throw Error('create <Basis> <Ziel> <Delta> oder apply <Basis> <Delta> <Ziel> <SHA256>')
}

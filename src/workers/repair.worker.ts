interface RepairedAvif {
  bytes: Uint8Array
  frameCount: number
  durationSeconds: number
  bitDepth: number
  channelCount: number
  compatibleProfileBrand: string | null
}

interface IsoBox {
  start: number
  size: number
  type: string
  headerSize: number
  end: number
}

const U32_MAX = 0xffff_ffffn
const I64_MAX = 0x7fff_ffff_ffff_ffffn
const textEncoder = new TextEncoder()

function fourCC(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset],
    data[offset + 1],
    data[offset + 2],
    data[offset + 3],
  )
}

function parseBox(
  data: Uint8Array,
  start: number,
  parentEnd = data.length,
): IsoBox {
  if (start < 0 || start + 8 > parentEnd) {
    throw new Error('Invalid/truncated ISO-BMFF box header.')
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let size = view.getUint32(start, false)
  const type = fourCC(data, start + 4)
  let headerSize = 8

  if (size === 1) {
    if (start + 16 > parentEnd)
      throw new Error(`Truncated large-size ${type} box.`)
    const largeSize = view.getBigUint64(start + 8, false)
    if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${type} box is too large for browser memory indexing.`)
    }
    size = Number(largeSize)
    headerSize = 16
  } else if (size === 0) {
    size = parentEnd - start
  }

  if (size < headerSize || start + size > parentEnd) {
    throw new Error(`Invalid ${type} box size.`)
  }

  return { start, size, type, headerSize, end: start + size }
}

function listChildren(
  data: Uint8Array,
  parent: IsoBox,
  payloadPrefixBytes = 0,
): IsoBox[] {
  const children: IsoBox[] = []
  let cursor = parent.start + parent.headerSize + payloadPrefixBytes

  while (cursor + 8 <= parent.end) {
    const child = parseBox(data, cursor, parent.end)
    children.push(child)
    cursor = child.end
  }

  if (cursor !== parent.end) {
    throw new Error(`Malformed children in ${parent.type} box.`)
  }

  return children
}

function findChild(
  data: Uint8Array,
  parent: IsoBox,
  type: string,
  payloadPrefixBytes = 0,
): IsoBox {
  const found = listChildren(data, parent, payloadPrefixBytes).find(
    (box) => box.type === type,
  )
  if (!found) throw new Error(`Required ${type} box is missing.`)
  return found
}

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const output = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const size = payload.byteLength + 8
  if (size > 0xffff_ffff)
    throw new Error(`${type} box exceeds the 32-bit box size limit.`)
  const output = new Uint8Array(size)
  const view = new DataView(output.buffer)
  view.setUint32(0, size, false)
  output.set(textEncoder.encode(type), 4)
  output.set(payload, 8)
  return output
}

function rebuildContainer(
  data: Uint8Array,
  parent: IsoBox,
  payloadPrefixBytes: number,
  replacements: Map<string, Uint8Array>,
  insertAfterType?: string,
  insertion?: Uint8Array,
): Uint8Array {
  const prefixStart = parent.start + parent.headerSize
  const childStart = prefixStart + payloadPrefixBytes
  const prefix = data.slice(prefixStart, childStart)
  const childParts: Uint8Array[] = []
  let inserted = false

  for (const child of listChildren(data, parent, payloadPrefixBytes)) {
    const replacement = replacements.get(child.type)
    childParts.push(replacement ?? data.slice(child.start, child.end))

    if (!inserted && insertion && child.type === insertAfterType) {
      childParts.push(insertion)
      inserted = true
    }
  }

  if (insertion && !inserted) {
    throw new Error(`Could not insert a child after ${insertAfterType}.`)
  }

  return makeBox(parent.type, concat([prefix, ...childParts]))
}

function readUnsigned(data: Uint8Array, offset: number, size: number): bigint {
  if (size === 0) return 0n
  if (size !== 1 && size !== 2 && size !== 4 && size !== 8) {
    throw new Error(`Unsupported ISO-BMFF integer width: ${size}.`)
  }
  if (offset + size > data.length)
    throw new Error('Truncated ISO-BMFF integer.')

  let value = 0n
  for (let i = 0; i < size; i++)
    value = (value << 8n) | BigInt(data[offset + i])
  return value
}

function writeUnsigned(
  data: Uint8Array,
  offset: number,
  size: number,
  value: bigint,
): void {
  if (size !== 1 && size !== 2 && size !== 4 && size !== 8) {
    throw new Error(`Unsupported ISO-BMFF integer width: ${size}.`)
  }
  const max = (1n << BigInt(size * 8)) - 1n
  if (value < 0n || value > max)
    throw new Error('ISO-BMFF offset overflow while repairing AVIF.')
  for (let i = size - 1; i >= 0; i--) {
    data[offset + i] = Number(value & 0xffn)
    value >>= 8n
  }
}

function getTimeFields(
  data: Uint8Array,
  box: IsoBox,
): {
  version: number
  timescale: bigint
  duration: bigint
  timescaleOffset: number
  durationOffset: number
  durationSize: number
} {
  const version = data[box.start + box.headerSize]
  if (version !== 0 && version !== 1) {
    throw new Error(`Unsupported ${box.type} version ${version}.`)
  }

  const creationAndModificationSize = version === 0 ? 8 : 16
  const timescaleOffset =
    box.start + box.headerSize + 4 + creationAndModificationSize
  const durationOffset = timescaleOffset + 4
  const durationSize = version === 0 ? 4 : 8
  const timescale = readUnsigned(data, timescaleOffset, 4)
  const duration = readUnsigned(data, durationOffset, durationSize)

  if (timescale === 0n) throw new Error(`${box.type} has a zero timescale.`)

  return {
    version,
    timescale,
    duration,
    timescaleOffset,
    durationOffset,
    durationSize,
  }
}

function patchMovieHeader(
  data: Uint8Array,
  mvhd: IsoBox,
  duration: bigint,
): Uint8Array {
  const original = data.slice(mvhd.start, mvhd.end)
  const info = getTimeFields(data, mvhd)

  if (info.durationSize === 4 && duration > U32_MAX) {
    throw new Error('Video is too long for the FFmpeg movie-header timescale.')
  }

  writeUnsigned(
    original,
    info.durationOffset - mvhd.start,
    info.durationSize,
    duration,
  )
  return original
}

function convertTrackHeaderToInfiniteV1(
  data: Uint8Array,
  tkhd: IsoBox,
): Uint8Array {
  const original = data.slice(tkhd.start, tkhd.end)
  const version = original[8]

  if (version === 1) {
    writeUnsigned(original, 36, 8, I64_MAX)
    return original
  }

  if (version !== 0 || original.byteLength !== 92) {
    throw new Error(
      'Unexpected track-header layout; refusing to rewrite it unsafely.',
    )
  }

  const creationTime = readUnsigned(original, 12, 4)
  const modificationTime = readUnsigned(original, 16, 4)
  const payload = concat([
    new Uint8Array([1, original[9], original[10], original[11]]), // version 1 + existing flags
    encodeU64(creationTime),
    encodeU64(modificationTime),
    original.slice(20, 28), // track ID + reserved
    encodeU64(I64_MAX), // infinite track duration for loop=0
    original.slice(32, 40), // reserved
    original.slice(40), // layer through width/height
  ])

  return makeBox('tkhd', payload)
}

function encodeU64(value: bigint): Uint8Array {
  const output = new Uint8Array(8)
  writeUnsigned(output, 0, 8, value)
  return output
}

function makeInfiniteEditList(movieDuration: bigint): Uint8Array {
  // ISO/IEC 23008-12: elst flags bit 0 means the edit list repeats.
  if (movieDuration <= U32_MAX) {
    const payload = concat([
      new Uint8Array([0, 0, 0, 1]), // version 0, flags = 1 (repeat)
      encodeU32(1),
      encodeU32(Number(movieDuration)),
      encodeI32(0), // media_time = 0
      encodeU32(0x0001_0000), // media_rate = 1.0
    ])
    return makeBox('edts', makeBox('elst', payload))
  }

  const payload = concat([
    new Uint8Array([1, 0, 0, 1]), // version 1, flags = 1 (repeat)
    encodeU32(1),
    encodeU64(movieDuration),
    encodeI64(0n),
    encodeU32(0x0001_0000),
  ])
  return makeBox('edts', makeBox('elst', payload))
}

function encodeU32(value: number): Uint8Array {
  const output = new Uint8Array(4)
  new DataView(output.buffer).setUint32(0, value, false)
  return output
}

function encodeI32(value: number): Uint8Array {
  const output = new Uint8Array(4)
  new DataView(output.buffer).setInt32(0, value, false)
  return output
}

function encodeI64(value: bigint): Uint8Array {
  const output = new Uint8Array(8)
  new DataView(output.buffer).setBigInt64(0, value, false)
  return output
}

function shiftIlocExtents(metaBytes: Uint8Array, delta: bigint): Uint8Array {
  const data = new Uint8Array(metaBytes)
  const meta = parseBox(data, 0)
  const iloc = findChild(data, meta, 'iloc', 4)
  let cursor = iloc.start + iloc.headerSize
  const version = data[cursor]
  if (version !== 0 && version !== 1 && version !== 2) {
    throw new Error(`Unsupported iloc version ${version}.`)
  }
  cursor += 4

  const offsetAndLength = data[cursor++]
  const baseAndIndex = data[cursor++]
  const offsetSize = offsetAndLength >> 4
  const lengthSize = offsetAndLength & 0x0f
  const baseOffsetSize = baseAndIndex >> 4
  const indexSize = version === 0 ? 0 : baseAndIndex & 0x0f

  const itemCount = Number(readUnsigned(data, cursor, version < 2 ? 2 : 4))
  cursor += version < 2 ? 2 : 4

  for (let item = 0; item < itemCount; item++) {
    cursor += version < 2 ? 2 : 4 // item_ID

    let constructionMethod = 0
    if (version === 1 || version === 2) {
      constructionMethod = Number(readUnsigned(data, cursor, 2) & 0x0fn)
      cursor += 2
    }

    const dataReferenceIndex = Number(readUnsigned(data, cursor, 2))
    cursor += 2
    const baseOffsetPosition = cursor
    const baseOffset = readUnsigned(data, cursor, baseOffsetSize)
    cursor += baseOffsetSize
    const extentCount = Number(readUnsigned(data, cursor, 2))
    cursor += 2

    for (let extent = 0; extent < extentCount; extent++) {
      if ((version === 1 || version === 2) && indexSize > 0) cursor += indexSize

      const extentOffsetPosition = cursor
      if (constructionMethod === 0 && dataReferenceIndex === 0) {
        if (offsetSize > 0) {
          const value = readUnsigned(data, cursor, offsetSize)
          writeUnsigned(data, cursor, offsetSize, value + delta)
        } else if (baseOffsetSize > 0 && extent === 0) {
          writeUnsigned(
            data,
            baseOffsetPosition,
            baseOffsetSize,
            baseOffset + delta,
          )
        } else {
          throw new Error('Cannot safely shift this AVIF item extent.')
        }
      }
      cursor += offsetSize
      cursor += lengthSize

      if (cursor > iloc.end)
        throw new Error('Malformed AVIF item-location box.')
      void extentOffsetPosition
    }
  }

  return data
}

function shiftChunkOffsets(moovBytes: Uint8Array, delta: bigint): Uint8Array {
  const data = new Uint8Array(moovBytes)
  const moov = parseBox(data, 0)
  const trak = findChild(data, moov, 'trak')
  const mdia = findChild(data, trak, 'mdia')
  const minf = findChild(data, mdia, 'minf')
  const stbl = findChild(data, minf, 'stbl')
  const offsets = listChildren(data, stbl).find(
    (box) => box.type === 'stco' || box.type === 'co64',
  )
  if (!offsets) throw new Error('AVIF track is missing its chunk-offset table.')

  const count = Number(
    readUnsigned(data, offsets.start + offsets.headerSize + 4, 4),
  )
  const entrySize = offsets.type === 'stco' ? 4 : 8
  let cursor = offsets.start + offsets.headerSize + 8

  for (let index = 0; index < count; index++) {
    const current = readUnsigned(data, cursor, entrySize)
    writeUnsigned(data, cursor, entrySize, current + delta)
    cursor += entrySize
  }

  return data
}

function getFrameCount(data: Uint8Array, moov: IsoBox): number {
  const trak = findChild(data, moov, 'trak')
  const mdia = findChild(data, trak, 'mdia')
  const minf = findChild(data, mdia, 'minf')
  const stbl = findChild(data, minf, 'stbl')
  const stsz = findChild(data, stbl, 'stsz')
  return Number(readUnsigned(data, stsz.start + stsz.headerSize + 8, 4))
}

/**
 * Repairs the FFmpeg 5.1.4 AVIF output used by @ffmpeg/core@0.12.10.
 *
 * That muxer can emit an empty `pixi` property and omit the repeated edit list
 * and track/movie durations for animated AVIF. The encoded AV1 sample bytes are
 * not changed. The edits mirror the corresponding boxes written by newer
 * FFmpeg versions: correct `pixi`, MA1B when the stream is baseline-profile
 * compatible, finite `mvhd`, infinite `tkhd`, and repeating `edts/elst`.
 */
function repairAnimatedAvif(input: Uint8Array): RepairedAvif {
  // Treat the input as read-only. All changed boxes are copied before mutation.
  const original = input
  const top = listTopLevel(original)
  const ftyp = top.find((box) => box.type === 'ftyp')
  const meta = top.find((box) => box.type === 'meta')
  const moov = top.find((box) => box.type === 'moov')
  const mdat = top.find((box) => box.type === 'mdat')

  if (!ftyp || !meta || !moov || !mdat) {
    throw new Error('FFmpeg output is missing an AVIF ftyp/meta/moov/mdat box.')
  }
  if (
    !(
      ftyp.start < meta.start &&
      meta.start < moov.start &&
      moov.end <= mdat.start
    )
  ) {
    throw new Error(
      'Unexpected AVIF box order; cannot safely repair media offsets.',
    )
  }
  if (fourCC(original, ftyp.start + ftyp.headerSize) !== 'avis') {
    throw new Error(
      'FFmpeg output is not marked as an animated AVIF (avis brand).',
    )
  }

  const iprp = findChild(original, meta, 'iprp', 4)
  const ipco = findChild(original, iprp, 'ipco')
  const av1c = findChild(original, ipco, 'av1C')
  const pixi = findChild(original, ipco, 'pixi')
  const av1Config = original.slice(av1c.start + av1c.headerSize, av1c.end)
  if (av1Config.byteLength < 4)
    throw new Error('AV1 configuration record is truncated.')
  if ((av1Config[0] & 0x80) === 0 || (av1Config[0] & 0x7f) !== 1) {
    throw new Error('Unsupported AV1 configuration-record version.')
  }

  const sequenceProfile = (av1Config[1] >> 5) & 0x07
  const sequenceLevel = av1Config[1] & 0x1f
  const highBitDepth = (av1Config[2] >> 6) & 0x01
  const twelveBit = (av1Config[2] >> 5) & 0x01
  const monochrome = (av1Config[2] >> 4) & 0x01
  const subsamplingX = (av1Config[2] >> 3) & 0x01
  const subsamplingY = (av1Config[2] >> 2) & 0x01
  const bitDepth = twelveBit ? 12 : highBitDepth ? 10 : 8
  const channelCount = monochrome ? 1 : 3
  const ispe = findChild(original, ipco, 'ispe')
  const width = Number(
    readUnsigned(original, ispe.start + ispe.headerSize + 4, 4),
  )
  const height = Number(
    readUnsigned(original, ispe.start + ispe.headerSize + 8, 4),
  )
  if (!width || !height)
    throw new Error('AVIF image dimensions are missing or invalid.')

  const pixiPayload = concat([
    new Uint8Array([0, 0, 0, 0]), // FullBox version and flags
    new Uint8Array([channelCount]),
    new Uint8Array(channelCount).fill(bitDepth),
  ])
  const newPixi = makeBox('pixi', pixiPayload)
  const newIpco = rebuildContainer(
    original,
    ipco,
    0,
    new Map([['pixi', newPixi]]),
  )
  const newIprp = rebuildContainer(
    original,
    iprp,
    0,
    new Map([['ipco', newIpco]]),
  )
  const newMetaInitial = rebuildContainer(
    original,
    meta,
    4,
    new Map([['iprp', newIprp]]),
  )

  // Signal a profile brand only when the AV1 sequence and dimensions meet
  // that profile's constraints. For image sequences, both Main and High
  // profile level limits are 5.1 (seq_level_idx <= 13).
  const pixels = width * height
  const profileBrand =
    sequenceProfile === 0 &&
    sequenceLevel <= 13 &&
    bitDepth <= 10 &&
    subsamplingX &&
    subsamplingY &&
    width <= 8192 &&
    height <= 4352 &&
    pixels <= 8_912_896
      ? 'MA1B'
      : sequenceProfile === 1 &&
          sequenceLevel <= 13 &&
          width <= 16384 &&
          height <= 8704 &&
          pixels <= 35_651_584
        ? 'MA1A'
        : null

  let newFtyp = original.slice(ftyp.start, ftyp.end)
  if (profileBrand) {
    const compatibleBrandsStart = ftyp.headerSize + 8
    const existing = new Set<string>()
    for (
      let offset = compatibleBrandsStart;
      offset + 4 <= newFtyp.length;
      offset += 4
    ) {
      existing.add(fourCC(newFtyp, offset))
    }
    if (!existing.has(profileBrand)) {
      const payload = concat([
        newFtyp.slice(ftyp.headerSize),
        textEncoder.encode(profileBrand),
      ])
      newFtyp = makeBox('ftyp', payload)
    }
  }

  const mvhd = findChild(original, moov, 'mvhd')
  const trak = findChild(original, moov, 'trak')
  const tkhd = findChild(original, trak, 'tkhd')
  const mdia = findChild(original, trak, 'mdia')
  const mdhd = findChild(original, mdia, 'mdhd')
  const mediaTime = getTimeFields(original, mdhd)
  const movieTime = getTimeFields(original, mvhd)

  if (mediaTime.duration === 0n)
    throw new Error('AV1 media track reports zero duration.')
  const movieDuration =
    (mediaTime.duration * movieTime.timescale + mediaTime.timescale - 1n) /
    mediaTime.timescale
  if (movieDuration === 0n)
    throw new Error('Calculated AVIF movie duration is zero.')

  const newMvhd = patchMovieHeader(original, mvhd, movieDuration)
  const newTkhd = convertTrackHeaderToInfiniteV1(original, tkhd)
  const edts = makeInfiniteEditList(movieDuration)

  const trackAlreadyHasEditList = listChildren(original, trak).some(
    (box) => box.type === 'edts',
  )
  const newTrak = trackAlreadyHasEditList
    ? rebuildContainer(
        original,
        trak,
        0,
        new Map([
          ['tkhd', newTkhd],
          ['edts', edts],
        ]),
      )
    : rebuildContainer(
        original,
        trak,
        0,
        new Map([['tkhd', newTkhd]]),
        'tkhd',
        edts,
      )
  const newMoov = rebuildContainer(
    original,
    moov,
    0,
    new Map([
      ['mvhd', newMvhd],
      ['trak', newTrak],
    ]),
  )

  const ftypDelta = newFtyp.byteLength - ftyp.size
  const metaDelta = newMetaInitial.byteLength - meta.size
  const moovDelta = newMoov.byteLength - moov.size
  const totalDelta = BigInt(ftypDelta + metaDelta + moovDelta)

  const newMeta = shiftIlocExtents(newMetaInitial, totalDelta)
  const shiftedMoov = shiftChunkOffsets(newMoov, totalDelta)

  const parts: Uint8Array[] = []
  for (const box of top) {
    if (box.type === 'ftyp') parts.push(newFtyp)
    else if (box.type === 'meta') parts.push(newMeta)
    else if (box.type === 'moov') parts.push(shiftedMoov)
    else parts.push(original.slice(box.start, box.end))
  }
  const bytes = concat(parts)

  // Validate the repaired structure before returning it.
  const repairedTop = listTopLevel(bytes)
  const repairedMoov = repairedTop.find((box) => box.type === 'moov')!
  const repairedMvhd = findChild(bytes, repairedMoov, 'mvhd')
  const repairedTrak = findChild(bytes, repairedMoov, 'trak')
  const repairedTkhd = findChild(bytes, repairedTrak, 'tkhd')
  const repairedEdts = findChild(bytes, repairedTrak, 'edts')
  const repairedMvhdInfo = getTimeFields(bytes, repairedMvhd)
  const trackDurationOffset = repairedTkhd.start + 36
  const trackDuration = readUnsigned(bytes, trackDurationOffset, 8)
  const elst = findChild(bytes, repairedEdts, 'elst')
  const elstFlags = bytes.slice(
    elst.start + elst.headerSize + 1,
    elst.start + elst.headerSize + 4,
  )
  const frameCount = getFrameCount(bytes, repairedMoov)

  if (
    repairedMvhdInfo.duration === 0n ||
    trackDuration !== I64_MAX ||
    elstFlags[2] !== 1
  ) {
    throw new Error(
      'Animated AVIF duration/loop metadata did not pass structural validation.',
    )
  }
  if (frameCount < 2)
    throw new Error('AVIF output contains fewer than two animation frames.')

  return {
    bytes,
    frameCount,
    durationSeconds: Number(mediaTime.duration) / Number(mediaTime.timescale),
    bitDepth,
    channelCount,
    compatibleProfileBrand: profileBrand,
  }
}

function listTopLevel(data: Uint8Array): IsoBox[] {
  const root: IsoBox = {
    start: 0,
    size: data.length,
    type: 'root',
    headerSize: 0,
    end: data.length,
  }
  return listChildren(data, root)
}

type RepairRequest = { type: 'repair'; buffer: ArrayBuffer }
type RepairResponse =
  | {
      type: 'complete'
      buffer: ArrayBuffer
      frameCount: number
      durationSeconds: number
      bitDepth: number
      channelCount: number
      compatibleProfileBrand: string | null
    }
  | { type: 'error'; message: string }

const scope = self as unknown as {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<RepairRequest>) => void,
  ): void
  postMessage(message: RepairResponse, transfer?: Transferable[]): void
}

scope.addEventListener('message', (event) => {
  if (event.data.type !== 'repair') return

  try {
    const result = repairAnimatedAvif(new Uint8Array(event.data.buffer))
    const buffer = result.bytes.buffer as ArrayBuffer

    scope.postMessage(
      {
        type: 'complete',
        buffer,
        frameCount: result.frameCount,
        durationSeconds: result.durationSeconds,
        bitDepth: result.bitDepth,
        channelCount: result.channelCount,
        compatibleProfileBrand: result.compatibleProfileBrand,
      },
      [buffer],
    )
  } catch (error) {
    scope.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

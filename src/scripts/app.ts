import ffmpegWasmURL from '@ffmpeg/core/wasm?url'
import ffmpegCoreURL from '@ffmpeg/core?url'
import { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg'

type EncoderPreference = 'auto' | 'software'
type TranscodeDetails = {
  inputCodec: string | null
  width: number
  height: number
  bitrate: number
  hardwareAcceleration: 'no-preference' | 'prefer-software'
  intermediateName: string
  intermediateBytes: number
}
type WorkerMessage =
  | { type: 'progress'; stage: string; progress: number }
  | { type: 'complete'; file: File; details: TranscodeDetails }
  | { type: 'error'; message: string }
type RepairMessage =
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

type RepairedInfo = {
  frameCount: number
  durationSeconds: number
  bitDepth: number
  channelCount: number
  compatibleProfileBrand: string | null
}
type CoreInfo = {
  package: '@ffmpeg/core@0.12.10'
  versionText: string
}

interface ImageDecoderFrameLike {
  image: { close(): void }
}
interface ImageDecoderLike {
  tracks: {
    ready: Promise<void>
    selectedTrack: { animated: boolean; frameCount: number } | null
  }
  completed: Promise<void>
  decode(options: { frameIndex: number }): Promise<ImageDecoderFrameLike>
  close(): void
}
interface ImageDecoderConstructorLike {
  new (init: {
    data: BufferSource | ReadableStream<BufferSource>
    type: string
    preferAnimation?: boolean
  }): ImageDecoderLike
  isTypeSupported(type: string): Promise<boolean>
}

const $ = <T extends HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing page element: ${selector}`)
  return element
}

const fileInput = $<HTMLInputElement>('#file-upload')
const bitrateInput = $<HTMLInputElement>('#bitrate')
const dimensionInput = $<HTMLSelectElement>('#max-dimension')
const convertButton = $<HTMLButtonElement>('#convert')
const progressWrap = $<HTMLDivElement>('#progress-wrap')
const progressBar = $<HTMLProgressElement>('#progress')
const progressValue = $<HTMLSpanElement>('#progress-value')
const statusText = $<HTMLSpanElement>('#status')
const notice = $<HTMLParagraphElement>('#notice')
const resultSection = $<HTMLElement>('#result')
const preview = $<HTMLImageElement>('#preview')
const outputInfo = $<HTMLParagraphElement>('#output-info')
const downloadLink = $<HTMLAnchorElement>('#download')

let selectedFile: File | null = null
let previewUrl: string | null = null
let intermediateUrl: string | null = null
let rawAvifUrl: string | null = null
let finalAvifDebugUrl: string | null = null
let reportUrl: string | null = null
let ffmpegInstance: FFmpeg | null = null
let ffmpegLoadPromise: Promise<FFmpeg> | null = null
let coreInfo: CoreInfo | null = null
let ffmpegLog: string[] = []
let repairDetails: RepairedInfo | null = null
let lastError = ''
let active = false

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, '') || 'converted'
}

function setNotice(message: string): void {
  notice.textContent = message
}

function setProgress(percent: number, stage: string): void {
  const safe = Math.max(0, Math.min(100, Math.round(percent)))
  progressBar.value = safe
  progressValue.textContent = `${safe}%`
  statusText.textContent = stage
}

function revoke(url: string | null): void {
  if (url) URL.revokeObjectURL(url)
}

function clearObjectUrls(): void {
  revoke(previewUrl)
  revoke(intermediateUrl)
  revoke(rawAvifUrl)
  revoke(finalAvifDebugUrl)
  revoke(reportUrl)
  previewUrl = null
  intermediateUrl = null
  rawAvifUrl = null
  finalAvifDebugUrl = null
  reportUrl = null
}

function clearPreviousResult(): void {
  clearObjectUrls()
  preview.removeAttribute('src')
  downloadLink.removeAttribute('href')
  resultSection.hidden = true
  ffmpegLog = []
  repairDetails = null
  lastError = ''
}

function addLog(line: string): void {
  const clean = line.trim()
  if (!clean) return
  ffmpegLog.push(clean)
  if (ffmpegLog.length > 300) ffmpegLog.shift()
}

function attachDownload(
  anchor: HTMLAnchorElement,
  blob: Blob | null,
  filename: string,
): string | null {
  if (!blob) {
    anchor.hidden = true
    anchor.removeAttribute('href')
    return null
  }
  const url = URL.createObjectURL(blob)
  anchor.href = url
  anchor.download = filename
  anchor.hidden = false
  return url
}

function runTranscodeWorker(
  file: File,
  bitrate: number,
  maxDimension: number,
  encoderPreference: EncoderPreference,
): Promise<{ file: File; details: TranscodeDetails }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../workers/transcode.worker.ts', import.meta.url),
      {
        type: 'module',
      },
    )
    let settled = false

    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      worker.terminate()
      callback()
    }

    worker.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
      const message = event.data
      if (message.type === 'progress') {
        setProgress(message.progress * 82, message.stage)
      } else if (message.type === 'complete') {
        finish(() => resolve({ file: message.file, details: message.details }))
      } else {
        finish(() => reject(new Error(message.message)))
      }
    })

    worker.addEventListener('error', (event) => {
      finish(() =>
        reject(new Error(event.message || 'Video encoding worker crashed.')),
      )
    })

    worker.postMessage({
      type: 'transcode',
      file,
      bitrate,
      maxDimension,
      encoderPreference,
    })
  })
}

function runRepairWorker(
  buffer: ArrayBuffer,
): Promise<{ buffer: ArrayBuffer; info: RepairedInfo }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../workers/repair.worker.ts', import.meta.url),
      {
        type: 'module',
      },
    )
    let settled = false

    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      worker.terminate()
      callback()
    }

    worker.addEventListener('message', (event: MessageEvent<RepairMessage>) => {
      const message = event.data
      if (message.type === 'error') {
        finish(() => reject(new Error(message.message)))
      } else {
        const { buffer: repaired, ...info } = message
        finish(() => resolve({ buffer: repaired, info }))
      }
    })

    worker.addEventListener('error', (event) => {
      finish(() =>
        reject(new Error(event.message || 'AVIF repair worker crashed.')),
      )
    })

    worker.postMessage({ type: 'repair', buffer }, [buffer])
  })
}

async function captureCommandLogs(
  ffmpeg: FFmpeg,
  args: string[],
): Promise<string> {
  const lines: string[] = []
  const handler = ({ message }: { message: string }) => {
    lines.push(message)
    addLog(message)
  }
  ffmpeg.on('log', handler)
  try {
    const exitCode = await ffmpeg.exec(args)
    if (exitCode !== 0)
      throw new Error(
        `FFmpeg command failed: ${args.join(' ')} (exit ${exitCode}).`,
      )
    return lines.join('\n')
  } finally {
    ffmpeg.off('log', handler)
  }
}

async function getFFmpeg(): Promise<FFmpeg> {
  if (ffmpegInstance) return ffmpegInstance
  if (ffmpegLoadPromise) return ffmpegLoadPromise

  ffmpegLoadPromise = (async () => {
    const instance = new FFmpeg()

    setProgress(
      83,
      'Loading FFmpeg WebAssembly core (first conversion only)...',
    )
    await instance.load({
      coreURL: ffmpegCoreURL,
      wasmURL: ffmpegWasmURL,
    })

    const versionOutput = await captureCommandLogs(instance, ['-version'])
    const firstLine =
      versionOutput
        .split(/\r?\n/)
        .find((line) => /ffmpeg version/i.test(line)) ?? versionOutput

    // This project deliberately uses one pinned, official ffmpeg.wasm core.
    // @ffmpeg/core@0.12.10 contains FFmpeg 5.1.4. Its AVIF muxer does not
    // provide the later loop/movie_timescale options, so every output follows
    // the same known-good path: mux AV1 packets, then repair AVIF sequence
    // metadata in the dedicated repair worker.
    coreInfo = {
      package: '@ffmpeg/core@0.12.10',
      versionText: firstLine.trim() || 'FFmpeg version unavailable',
    }

    // Keep the loaded FFmpeg instance and its WASM worker alive between jobs.
    ffmpegInstance = instance
    return instance
  })()

  try {
    return await ffmpegLoadPromise
  } catch (error) {
    ffmpegLoadPromise = null
    throw error
  }
}

async function removeOpfsFile(name: string): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory()
    await root.removeEntry(name)
  } catch {
    // The file may already have been deleted or OPFS may be unavailable.
  }
}

async function muxAv1FileToAvif(
  intermediateFile: File,
): Promise<{ blob: Blob; info: RepairedInfo; version: CoreInfo }> {
  const ffmpeg = await getFFmpeg()
  if (!coreInfo) throw new Error('FFmpeg core version was not detected.')

  const mountPoint = `/opfs-input-${crypto.randomUUID()}`
  const inputPath = `${mountPoint}/${intermediateFile.name}`
  const outputName = `avif-output-${crypto.randomUUID()}.avif`
  const outputPath = `/${outputName}`
  const logHandler = ({ message }: { message: string }) => {
    addLog(message)
    const clean = message.trim()
    if (clean) statusText.textContent = `Muxing: ${clean.slice(-110)}`
  }

  let directoryCreated = false
  let inputMounted = false
  let outputCreated = false

  try {
    setProgress(84, 'Mounting WORKERFS...')
    await ffmpeg.createDir(mountPoint)
    directoryCreated = true

    // WORKERFS mounts the File object read-only in FFmpeg's worker. It avoids
    // copying the entire intermediate MP4 into FFmpeg's in-memory MEMFS.
    await ffmpeg.mount(
      FFFSType.WORKERFS,
      { files: [intermediateFile] },
      mountPoint,
    )
    inputMounted = true

    ffmpeg.on('log', logHandler)
    setProgress(86, 'Muxing AV1 packets into animated AVIF (stream copy)...')

    outputCreated = true // Delete a partial output too if muxing fails.
    // The pinned official @ffmpeg/core@0.12.10 uses FFmpeg 5.1.4.
    // Its AVIF muxer writes the AV1 image sequence but does not expose the
    // later -loop / -movie_timescale options. The repair worker below always
    // writes the animated-AVIF edit list and duration metadata.
    const exitCode = await ffmpeg.exec([
      '-hide_banner',
      '-y',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-c:v',
      'copy',
      '-fps_mode',
      'passthrough',
      '-f',
      'avif',
      outputPath,
    ])

    if (exitCode !== 0)
      throw new Error(`FFmpeg AVIF muxing failed (exit code ${exitCode}).`)

    setProgress(91, 'Reading AVIF output...')
    const data = await ffmpeg.readFile(outputPath)
    if (typeof data === 'string' || data.byteLength === 0) {
      throw new Error('FFmpeg returned an empty AVIF file.')
    }

    const rawOutputBuffer =
      data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? (data.buffer as ArrayBuffer)
        : (data.slice().buffer as ArrayBuffer)

    setProgress(93, 'Writing animated-AVIF duration and looping metadata...')
    const repaired = await runRepairWorker(rawOutputBuffer)
    const finalBlob = new Blob([repaired.buffer], { type: 'image/avif' })

    return { blob: finalBlob, info: repaired.info, version: coreInfo }
  } finally {
    ffmpeg.off('log', logHandler)

    // Always clean up files and mounts, but deliberately keep the FFmpeg instance
    // and its WASM worker alive so its allocated memory can be reused next time.
    if (outputCreated)
      await ffmpeg.deleteFile(outputPath).catch(() => undefined)
    if (inputMounted) await ffmpeg.unmount(mountPoint).catch(() => undefined)
    if (directoryCreated)
      await ffmpeg.deleteDir(mountPoint).catch(() => undefined)
    await removeOpfsFile(intermediateFile.name)
  }
}

async function verifyAnimationWithImageDecoder(
  blob: Blob,
): Promise<number | null> {
  const Decoder = (
    globalThis as unknown as { ImageDecoder?: ImageDecoderConstructorLike }
  ).ImageDecoder
  if (!Decoder || !(await Decoder.isTypeSupported('image/avif'))) return null

  let decoder: ImageDecoderLike | null = null
  try {
    decoder = new Decoder({
      data: blob.stream() as ReadableStream<BufferSource>,
      type: 'image/avif',
      preferAnimation: true,
    })
    await decoder.tracks.ready
    await decoder.completed

    const track = decoder.tracks.selectedTrack
    if (!track?.animated || track.frameCount < 2) {
      throw new Error(
        'The browser parsed the AVIF, but did not find an animated track with at least two frames.',
      )
    }

    const first = await decoder.decode({ frameIndex: 0 })
    first.image.close()
    const last = await decoder.decode({ frameIndex: track.frameCount - 1 })
    last.image.close()
    return track.frameCount
  } finally {
    decoder?.close()
  }
}

async function verifyWithHtmlImage(blob: Blob): Promise<void> {
  const temporaryUrl = URL.createObjectURL(blob)
  const image = new Image()
  image.decoding = 'async'
  image.src = temporaryUrl
  try {
    await image.decode()
    if (image.naturalWidth === 0 || image.naturalHeight === 0) {
      throw new Error(
        'The browser decoded the file but reported zero image dimensions.',
      )
    }
  } finally {
    URL.revokeObjectURL(temporaryUrl)
  }
}

async function verifyExport(blob: Blob): Promise<number | null> {
  if (blob.size < 64)
    throw new Error('The AVIF is unexpectedly small or truncated.')
  const frameCount = await verifyAnimationWithImageDecoder(blob)
  await verifyWithHtmlImage(blob)
  return frameCount
}

fileInput.addEventListener('change', () => {
  selectedFile = fileInput.files?.[0] ?? null
  clearPreviousResult()
  setNotice('')

  if (!selectedFile) {
    convertButton.disabled = true
    return
  }

  convertButton.disabled = false
})

convertButton.addEventListener('click', async () => {
  if (!selectedFile || active) return

  const bitrateMbps = Number(bitrateInput.value)
  const maxDimension = Number(dimensionInput.value)
  const encoderPreference: EncoderPreference = "auto"

  if (!Number.isFinite(bitrateMbps) || bitrateMbps < 0.25 || bitrateMbps > 30) {
    setNotice('Choose a bitrate between 0.25 and 30 Mbps.')
    return
  }
  if (!Number.isFinite(maxDimension) || maxDimension < 2) {
    setNotice('Choose a valid maximum dimension.')
    return
  }

  const file = selectedFile
  active = true
  clearPreviousResult()
  convertButton.disabled = true
  fileInput.disabled = true
  bitrateInput.disabled = true
  dimensionInput.disabled = true
  progressWrap.hidden = false
  progressBar.value = 0
  setProgress(0, 'Starting...')

  let intermediateFile: File | null = null

  try {
    setProgress(1, 'Demuxing, decoding and encoding AV1...')
    const encoded = await runTranscodeWorker(
      file,
      Math.round(bitrateMbps * 1_000_000),
      maxDimension,
      encoderPreference,
    )
    intermediateFile = encoded.file

    const muxed = await muxAv1FileToAvif(intermediateFile)
    repairDetails = muxed.info

    setProgress(96, 'Checking AVIF animation and browser decoding...')
    await verifyExport(muxed.blob)

    previewUrl = URL.createObjectURL(muxed.blob)
    preview.src = previewUrl

    const name = baseName(file.name)
    downloadLink.href = previewUrl
    downloadLink.download = `${name}.avif`
    outputInfo.textContent = [
      formatBytes(muxed.blob.size),
      `${repairDetails.durationSeconds.toFixed(2)} seconds`,
      `${encoded.details.width}×${encoded.details.height}`,
    ].join(' · ')
    resultSection.hidden = false

    setProgress(100, 'Complete')
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    console.error(error)
    setNotice(`Conversion failed: ${lastError}`)
  } finally {
    // If muxing failed before its own cleanup ran, remove the OPFS source file.
    if (intermediateFile) await removeOpfsFile(intermediateFile.name)

    active = false
    convertButton.disabled = !selectedFile
    fileInput.disabled = false
    bitrateInput.disabled = false
    dimensionInput.disabled = false
  }
})

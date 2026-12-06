import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  canEncodeVideo,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
} from 'mediabunny'

type EncoderPreference = 'auto' | 'software'

type TranscodeRequest = {
  type: 'transcode'
  file: File
  bitrate: number
  maxDimension: number
  encoderPreference: EncoderPreference
}

type TranscodeDetails = {
  inputCodec: string | null
  width: number
  height: number
  bitrate: number
  hardwareAcceleration: 'no-preference' | 'prefer-software'
  intermediateName: string
  intermediateBytes: number
}

type WorkerResponse =
  | { type: 'progress'; stage: string; progress: number }
  | { type: 'complete'; file: File; details: TranscodeDetails }
  | { type: 'error'; message: string }

const scope = self as unknown as {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<TranscodeRequest>) => void,
  ): void
  postMessage(message: WorkerResponse): void
}

function post(message: WorkerResponse): void {
  scope.postMessage(message)
}

function evenDimension(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2)
}

scope.addEventListener('message', (event) => {
  if (event.data.type === 'transcode') void transcode(event.data)
})

async function transcode(request: TranscodeRequest): Promise<void> {
  const input = new Input({
    source: new BlobSource(request.file),
    formats: ALL_FORMATS,
  })

  let opfsRoot: FileSystemDirectoryHandle | null = null
  let intermediateName: string | null = null
  let writable: FileSystemWritableFileStream | null = null
  let completed = false

  try {
    post({ type: 'progress', stage: 'Inspecting input video', progress: 0 })

    if (!(await input.canRead())) {
      throw new Error('Mediabunny could not identify this file/container.')
    }

    const videoTrack = await input.getPrimaryVideoTrack()
    if (!videoTrack) throw new Error('The selected file has no video track.')

    const inputCodec = await videoTrack.getCodec()
    if (!(await videoTrack.canDecode())) {
      throw new Error(
        `This browser cannot decode the input video${inputCodec ? ` (${inputCodec})` : ''}. ` +
          'The container may be supported while its contained codec is not.',
      )
    }

    const sourceWidth = await videoTrack.getDisplayWidth()
    const sourceHeight = await videoTrack.getDisplayHeight()
    if (!sourceWidth || !sourceHeight)
      throw new Error('Could not read video dimensions.')

    const scale = Math.min(
      1,
      request.maxDimension / Math.max(sourceWidth, sourceHeight),
    )
    const baseWidth = evenDimension(sourceWidth * scale)
    const baseHeight = evenDimension(sourceHeight * scale)

    const accelerationModes: Array<'no-preference' | 'prefer-software'> =
      request.encoderPreference === 'software'
        ? ['prefer-software']
        : ['no-preference', 'prefer-software']

    const dimensionScales = [1, 0.85, 0.7, 0.55]
    const bitrateScales = [1, 0.8, 0.6, 0.4]
    let selected: {
      width: number
      height: number
      bitrate: number
      hardwareAcceleration: 'no-preference' | 'prefer-software'
    } | null = null

    probe: for (const hardwareAcceleration of accelerationModes) {
      for (const dimensionScale of dimensionScales) {
        const width = evenDimension(baseWidth * dimensionScale)
        const height = evenDimension(baseHeight * dimensionScale)

        for (const bitrateScale of bitrateScales) {
          const bitrate = Math.max(
            250_000,
            Math.round(request.bitrate * bitrateScale),
          )
          const supported = await canEncodeVideo('av1', {
            width,
            height,
            quality: new Quality({ bitrate }),
            hardwareAcceleration,
          })

          if (supported) {
            selected = { width, height, bitrate, hardwareAcceleration }
            break probe
          }
        }
      }
    }

    if (!selected) {
      throw new Error(
        'This browser/device did not expose a compatible AV1 encoder for the tested sizes. ' +
          'Try a smaller output dimension or another browser/device.',
      )
    }

    // OPFS keeps the intermediate MP4 disk-backed instead of holding the entire
    // encoded video in a JavaScript ArrayBuffer. OPFS is available in dedicated
    // workers on supported secure origins (HTTPS / localhost).
    if (!navigator.storage?.getDirectory) {
      throw new Error(
        'This browser does not support the Origin Private File System (OPFS). ' +
          'Use a current Chrome/Edge browser over HTTPS or localhost.',
      )
    }

    opfsRoot = await navigator.storage.getDirectory()
    intermediateName = `avif-intermediate-${crypto.randomUUID()}.mp4`
    const fileHandle = await opfsRoot.getFileHandle(intermediateName, {
      create: true,
    })
    writable = await fileHandle.createWritable({ keepExistingData: false })

    const { width, height, bitrate, hardwareAcceleration } = selected
    post({
      type: 'progress',
      stage: `Encoding AV1 · ${width}×${height} · ${(bitrate / 1_000_000).toFixed(2)} Mbps`,
      progress: 0,
    })

    // StreamTarget writes file chunks at their specified offsets. FileSystemWritableFileStream
    // supports positioned writes, and chunking reduces the number of small OPFS writes.
    const target = new StreamTarget(
      writable as unknown as WritableStream<
        import('mediabunny').StreamTargetChunk
      >,
      { chunked: true, chunkSize: 4 * 1024 * 1024 },
    )

    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target,
    })

    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      video: {
        codec: 'av1',
        quality: new Quality({ bitrate }),
        width,
        height,
        fit: 'contain',
        hardwareAcceleration,
        // A single initial random-access point avoids the known class of hardware
        // AV1 encoders that omit a repeated sequence-header OBU on later key chunks.
        // Adjust for longer source clips if seeking/independent random access is needed.
        keyFrameInterval: 86_400,
      },
      audio: { discard: true },
    })

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks
        .map((item: { reason?: string | null }) => item.reason)
        .filter(Boolean)
        .join(', ')
      throw new Error(
        `Mediabunny could not create the video output${reasons ? `: ${reasons}` : '.'}`,
      )
    }

    conversion.onProgress = (progress: number) => {
      post({
        type: 'progress',
        stage: 'Decoding and encoding AV1',
        progress: Math.max(0, Math.min(1, progress)),
      })
    }

    await conversion.execute()
    // Conversion finalizes Output, which closes StreamTarget's writable stream.
    writable = null

    const intermediateFile = await fileHandle.getFile()
    if (intermediateFile.size === 0) {
      throw new Error(
        'AV1 encoding completed but the OPFS intermediate file is empty.',
      )
    }

    completed = true
    post({
      type: 'complete',
      file: intermediateFile,
      details: {
        inputCodec,
        width,
        height,
        bitrate,
        hardwareAcceleration,
        intermediateName,
        intermediateBytes: intermediateFile.size,
      },
    })
  } catch (error) {
    post({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    input.dispose()

    if (!completed && writable) {
      try {
        await writable.abort()
      } catch {
        // It may already have been closed by Conversion cancellation/finalization.
      }
    }

    if (!completed && opfsRoot && intermediateName) {
      try {
        await opfsRoot.removeEntry(intermediateName)
      } catch {
        // Ignore cleanup errors; conversion error is more useful to the user.
      }
    }
  }
}

export const audioTypes: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
}

const aliases = new Map([
  ['audio/opus', 'audio/ogg'],
  ['application/ogg', 'audio/ogg'],
  ['audio/x-ogg', 'audio/ogg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/wave', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav']
])

export function canonicalAudioType(type: string) {
  return aliases.get(type) ?? type
}

// Ogg uses a non-reflected CRC with the page checksum field zeroed (RFC 3533).
const oggTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i << 24
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0)
  }
  return crc
})

function validPage(data: Buffer, offset: number, end: number) {
  let crc = 0
  for (let i = offset; i < end; i++) {
    const byte = i >= offset + 22 && i < offset + 26 ? 0 : data[i]
    crc = (crc << 8) ^ oggTable[(crc >>> 24) ^ byte]
  }
  return crc >>> 0 === data.readUInt32LE(offset + 22)
}

function oggAudio(data: Buffer) {
  let offset = 0
  let pages = 0
  while (offset < data.length) {
    if (offset + 27 > data.length || data.toString('latin1', offset, offset + 5) !== 'OggS\0') {
      return false
    }
    const start = offset + 27 + data[offset + 26]
    let end = start
    if (start > data.length) {
      return false
    }
    for (let i = offset + 27; i < start; i++) {
      end += data[i]
    }
    if (end > data.length || !validPage(data, offset, end)) {
      return false
    }
    if (!pages) {
      const packet = data.subarray(start, end)
      const opus = packet.length >= 19 && packet.toString('latin1', 0, 8) === 'OpusHead'
      const vorbis = packet.length >= 30 && packet.toString('latin1', 0, 7) === '\x01vorbis'
      if (!opus && !vorbis) {
        return false
      }
    }
    offset = end
    pages++
  }
  return pages >= 3
}

function mp3Audio(data: Buffer) {
  let offset = 0
  if (data.toString('latin1', 0, 3) === 'ID3') {
    const size = data.subarray(6, 10)
    if (size.length !== 4 || size.some((n) => n >= 128)) {
      return false
    }
    offset = 10 + size.reduce((sum, n) => sum * 128 + n, 0)
  }
  return (
    data.length > offset + 4 &&
    data[offset] === 0xff &&
    (data[offset + 1] & 0xe6) === 0xe2 &&
    (data[offset + 1] & 0x18) !== 0x08 &&
    (data[offset + 2] & 0xf0) !== 0xf0 &&
    (data[offset + 2] & 0x0c) !== 0x0c
  )
}

// Check container and audio signatures before sending untrusted CDN bytes to the host.
export function matchesAudio(data: Buffer, type: string) {
  switch (type) {
    case 'audio/ogg':
      return oggAudio(data)
    case 'audio/mpeg':
      return mp3Audio(data)
    case 'audio/wav':
      return (
        data.length > 44 &&
        data.toString('latin1', 0, 4) === 'RIFF' &&
        data.toString('latin1', 8, 12) === 'WAVE' &&
        data.includes('fmt ') &&
        data.includes('data')
      )
    case 'audio/mp4':
      return (
        data.toString('latin1', 4, 8) === 'ftyp' &&
        data.includes('mdat') &&
        data.includes('hdlr\0\0\0\0\0\0\0\0soun') &&
        !data.includes('hdlr\0\0\0\0\0\0\0\0vide')
      )
    case 'audio/webm': {
      const header = data.subarray(0, 65536)
      return (
        header.toString('hex', 0, 4) === '1a45dfa3' &&
        header.includes('webm') &&
        (header.includes('A_OPUS') || header.includes('A_VORBIS')) &&
        !header.includes('V_VP') &&
        !header.includes('V_AV1')
      )
    }
    default:
      return false
  }
}

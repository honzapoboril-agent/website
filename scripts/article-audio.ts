import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import remarkGfm from 'remark-gfm'
import remarkMdc from 'remark-mdc'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { isAlias, isMap, isScalar, parseDocument } from 'yaml'

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMdc)
const segmenter = new Intl.Segmenter('cs', { granularity: 'sentence' })
const authorList = new Intl.ListFormat('cs')
const requestLimit = 5_000

interface MarkdownNode {
  type: string
  name?: string
  attributes?: Record<string, unknown>
  value?: string
  children?: MarkdownNode[]
}

function frontmatter(source: string) {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?=\r?$)/m.exec(source)
  if (!match || match.index !== 0) throw new Error('Markdown nemá platný frontmatter.')
  const header = match[1]!
  const document = parseDocument(header)
  const map = document.contents
  if (document.errors.length || !isMap(map)) throw new Error('Frontmatter musí být platná YAML mapa.')
  return {
    document,
    map,
    header,
    start: match[0].indexOf('\n') + 1,
    body: source.slice(match[0].length),
  }
}

function spokenNode(node: MarkdownNode): string {
  const children = (separator = '') => node.children?.map(spokenNode).filter(text => text !== '').join(separator) ?? ''
  switch (node.type) {
    case 'text':
    case 'inlineCode':
      return node.value ?? ''
    case 'break':
      return ' '
    case 'link':
    case 'linkReference': {
      const label = children()
      return /^(?:https?:\/\/|www\.)\S+$/i.test(label) ? '' : label
    }
    case 'textComponent':
      return children() || (node.name === 'u-button' && typeof node.attributes?.label === 'string' ? node.attributes.label : '')
    case 'root':
    case 'blockquote':
    case 'containerComponent':
    case 'componentContainerSection':
    case 'list':
    case 'listItem':
    case 'table':
      return children('\n\n')
    case 'tableRow':
      return children(', ')
    case 'paragraph':
    case 'heading':
    case 'emphasis':
    case 'strong':
    case 'delete':
    case 'tableCell':
      return children()
    default:
      return ''
  }
}

function spokenMarkdown(source: string) {
  return spokenNode(markdown.parse(source))
    .split(/\n{2,}/)
    .map(paragraph => paragraph.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
    .normalize('NFC')
}

function spokenTitle(value: unknown) {
  const title = typeof value === 'string' && spokenMarkdown(value)
  if (!title) throw new Error('Ve frontmatteru chybí titulek nebo jméno.')
  return title
}

function sentence(text: string) {
  return /[.!?…][”"’»)]*$/.test(text) ? text : `${text}.`
}

export async function prepareArticleAudio(source: string, readAuthor: (id: string) => Promise<string | undefined>) {
  const article = frontmatter(source)
  const { title: articleTitle, audio, audioDuration, audioLength, authors = [] } = article.document.toJS({ maxAliasCount: 20 })
  const title = spokenTitle(articleTitle)
  if (!Array.isArray(authors) || authors.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(id))) {
    throw new Error('Pole authors musí obsahovat identifikátory profilů.')
  }
  const profiles = await Promise.all(authors.map(async (id: string) => {
    const profile = await readAuthor(id)
    if (profile === undefined) throw new Error(`Chybí profil autora ${id}.`)
    const author = frontmatter(profile)
    const { title, donateLnAddress } = author.document.toJS({ maxAliasCount: 20 })
    return {
      name: spokenTitle(title),
      bio: spokenMarkdown(author.body),
      donateAddress: typeof donateLnAddress === 'string' ? donateLnAddress.trim() : '',
    }
  }))

  const multiple = profiles.length > 1
  const names = authorList.format(profiles.map(profile => profile.name)).replace(/\s+/g, ' ')
  const donors = profiles.filter(profile => profile.donateAddress)
  let authorSupport = ''
  if (donors.length) {
    authorSupport = multiple
      ? `Přes Lightning můžeš podpořit: ${authorList.format(donors.map(({ name, donateAddress }) => `${name} na adrese ${donateAddress}`)).replace(/\s+/g, ' ')}.`
      : `Podpoř autora na LN adrese ${donors[0]!.donateAddress}.`
  }
  const podcastSupport = `Podpoř ${authorSupport ? 'také ' : ''}tvorbu podcastu a audio verzí článků na LN adrese podcast@jednadvacet.org. K poslechu můžeš použít i podcastovou aplikaci podporující streamování satů přes Value for Value.`
  const text = [
    sentence(title),
    names && sentence(`${multiple ? 'Autoři' : 'Autor'} ${names}`),
    spokenMarkdown(article.body),
    names && (multiple ? 'O autorech.' : 'O autorovi.'),
    ...profiles.map(({ name, bio }) => [sentence(name), bio].filter(Boolean).join(' ')),
    authorSupport ? `Líbí se ti článek? ${authorSupport} ${podcastSupport}` : podcastSupport,
  ].filter(Boolean).join('\n\n')
  return {
    title, text, audio: typeof audio === 'string' ? audio : undefined,
    audioDuration: typeof audioDuration === 'number' ? audioDuration : undefined,
    audioLength: typeof audioLength === 'number' ? audioLength : undefined,
  }
}

export interface ArticleAudio {
  url: string
  duration: number
  length: number
}

function setFrontmatterValue(source: string, field: string, value: string) {
  const { document, map, header, start } = frontmatter(source)
  const existing = document.get(field, true)
  let updated: string
  if (existing !== undefined) {
    if ((!isScalar(existing) && !isAlias(existing)) || !existing.range) {
      throw new Error(`Pole ${field} musí být jednoduchá hodnota.`)
    }
    const [from, to] = existing.range
    const newline = /\r?\n$/.exec(header.slice(from, to))?.[0] ?? ''
    const space = header[from - 1] === ':' ? ' ' : ''
    updated = `${header.slice(0, from)}${space}${value}${newline}${header.slice(to)}`
  } else if (map.flow) {
    const end = map.range[1] - 1
    const separator = !map.items.length || header.slice(0, end).trimEnd().endsWith(',') ? '' : ', '
    updated = `${header.slice(0, end)}${separator}${field}: ${value}${header.slice(end)}`
  } else {
    const newline = source.slice(0, start).endsWith('\r\n') ? '\r\n' : '\n'
    const indent = /^ */.exec(header.slice(0, map.range[0]).split('\n').at(-1) ?? '')?.[0] ?? ''
    updated = `${header}${indent}${field}: ${value}${newline}`
  }
  return source.slice(0, start) + updated + source.slice(start + header.length)
}

export function setArticleAudio(source: string, audio: ArticleAudio) {
  for (const [field, value] of Object.entries({
    audio: audio.url, audioDuration: audio.duration, audioLength: audio.length,
  })) {
    source = setFrontmatterValue(source, field, JSON.stringify(value))
  }
  return source
}

function speechChunks(text: string) {
  if (!text) throw new Error('Chybí text k předčítání.')
  // Keep the original text at boundaries; the concatenated inputs equal the preview.
  const chunks: string[] = []
  while (text.length > requestLimit) {
    const window = text.slice(0, requestLimit)
    const min = requestLimit / 2
    let end = window.lastIndexOf('\n\n') + 2
    if (end < min) end = [...segmenter.segment(window)].at(-1)?.index ?? 0
    if (end < min) end = window.lastIndexOf(' ') + 1
    if (end < min) end = /[\uD800-\uDBFF]$/.test(window) ? requestLimit - 1 : requestLimit
    chunks.push(text.slice(0, end))
    text = text.slice(end)
  }
  chunks.push(text)
  return chunks
}

export async function generateArticleAudio(text: string) {
  const key = process.env.PPQ_API_KEY
  if (!key) throw new Error('Chybí PPQ_API_KEY.')
  const chunks = speechChunks(text)
  const run = promisify(execFile)
  await run('ffmpeg', ['-version'])
  await run('ffprobe', ['-version'])
  const directory = await mkdtemp(join(tmpdir(), 'article-audio-'))
  try {
    const files: string[] = []
    for (const [index, input] of chunks.entries()) {
      const response = await fetch('https://api.ppq.ai/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input,
          model: 'eleven_v4',
          language: 'cs',
          voice: 'ycbyWsnf4hqZgdpKHqiU', // Rina
        }),
        signal: AbortSignal.timeout(120_000),
        redirect: 'error',
      })
      if (!response.ok) throw new Error(`PPQ audio: HTTP ${response.status}.`)
      if (!/^(audio\/|application\/octet-stream)/i.test(response.headers.get('content-type') ?? '')) {
        throw new Error('PPQ nevrátil zvukový soubor.')
      }
      const file = `${index}.mp3`
      await writeFile(join(directory, file), Buffer.from(await response.arrayBuffer()))
      files.push(`file '${file}'`)
    }
    await writeFile(join(directory, 'files.txt'), files.join('\n'))
    const output = join(directory, 'article.m4a')
    await run('ffmpeg', [
      '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'files.txt',
      '-map', '0:a:0', '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '96k', '-ac', '1', '-ar', '44100',
      '-movflags', '+faststart', output,
    ], { cwd: directory, timeout: 120_000 })
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', output,
    ], { timeout: 30_000 })
    const seconds = Number(stdout.trim())
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Nepodařilo se zjistit délku nahrávky.')
    return { body: await readFile(output), duration: Math.max(1, Math.round(seconds)) }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [, , file, option, output, extra] = process.argv
    if (!file || extra || (option && (option !== '--output' || !output?.endsWith('.m4a')))) {
      throw new Error('Použití: node scripts/article-audio.ts <článek.md> [--output <nahrávka.m4a>]')
    }
    const root = dirname(dirname(resolve(file)))
    const article = await prepareArticleAudio(await readFile(file, 'utf8'), async id => {
      try {
        return await readFile(join(root, 'people', `${id}.md`), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })
    if (output) await writeFile(output, (await generateArticleAudio(article.text)).body)
    else console.log(article.text)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Příprava audia selhala.')
    process.exitCode = 1
  }
}
